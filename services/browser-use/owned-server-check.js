'use strict';

/**
 * OS-level ownership check for servers started by Jenny in a chat.
 *
 * When the model asks the browser to open a loopback URL that the user did not
 * spell out, the consent gate can skip the new-site card if (and only if) the
 * listening TCP socket(s) that can answer that loopback target are all owned by
 * a live, identity-verified background job started by the same chat.
 *
 * Workspace-writable files (`status.json`, `live-output.json`) and process
 * stdout are never consulted here. Every failure, timeout, or unverified PID
 * fails closed (`false`), falling back to the normal approval card.
 */

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const { collectDescendants, indexRows, listProcessRows } = require('../backend/process-tree-tools');
const { sanitizeSpawnEnv } = require('../backend/sanitize-spawn-env');
const { classifyAddress, normalizeHostname } = require('./url-guard');

const DEFAULT_TIMEOUT_MS = 2500;
const MAX_DESCENDANT_PIDS = 256;
const MAX_LINUX_PROC_BYTES = 2 * 1024 * 1024;
const MAX_LINUX_FDS_PER_PID = 2048;
const MAX_EXEC_BUFFER_BYTES = 4 * 1024 * 1024;
const DOTNET_UNIX_EPOCH_TICKS = 621355968000000000n;
const DOTNET_TICKS_PER_MS = 10000n;
const IPV4_MAPPED_PREFIX = '::ffff:';
const WINDOWS_LISTEN_FOREIGNS = new Set(['0.0.0.0:0', '[::]:0']);

function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function splitHostPort(raw) {
  const text = String(raw || '').trim();
  const colon = text.lastIndexOf(':');
  if (colon <= 0) return null;
  const portText = text.slice(colon + 1);
  if (!/^\d{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  if (!validPort(port)) return null;
  return { host: text.slice(0, colon), port };
}

function isLoopbackHost(host) {
  return host === 'localhost' || host.endsWith('.localhost') || classifyAddress(host) === 'loopback';
}

/** Normalizes a listening socket's local address for loopback matching. */
function normalizeListenHost(raw) {
  let host = String(raw || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zone = host.indexOf('%');
  if (zone >= 0) host = host.slice(0, zone);
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host === '*') return '*';
  if (host === '0:0:0:0:0:0:0:0') return '::';
  if (host.startsWith(IPV4_MAPPED_PREFIX)) {
    const embedded = host.slice(IPV4_MAPPED_PREFIX.length);
    if (embedded === '0.0.0.0' || classifyAddress(embedded) === 'loopback') return embedded;
  }
  return host;
}

/**
 * Whether a TCP socket listening on `listenHost` can receive a loopback
 * connection aimed at `targetHost` (from url-guard's loopback verdict).
 */
function listenerMatchesTargetHost(listenHost, targetHost) {
  const listen = normalizeListenHost(listenHost);
  const target = normalizeHostname(targetHost);
  if (!listen || !target || !isLoopbackHost(target)) return false;
  if (listen === '*' || listen === '::') return true;
  if (target === 'localhost' || target.endsWith('.localhost')) {
    return listen === '127.0.0.1' || listen === '0.0.0.0' || listen === '::1';
  }
  if (target === '::1') return listen === '::1';
  return listen === target || listen === '0.0.0.0';
}

/** Converts Windows CIM CreationDate `.ToUniversalTime().Ticks` to Unix ms. */
function windowsTicksToUnixMs(ticksText) {
  const raw = String(ticksText || '').trim();
  if (!/^\d{15,20}$/.test(raw)) return null;
  try {
    const diff = BigInt(raw) - DOTNET_UNIX_EPOCH_TICKS;
    return diff >= 0n ? Number(diff / DOTNET_TICKS_PER_MS) : null;
  } catch (_error) {
    return null;
  }
}

/**
 * Parses `netstat -ano` output on any Windows locale.
 * Listening TCP sockets uniquely carry foreign address `0.0.0.0:0` or `[::]:0`,
 * avoiding any dependence on localized state strings (e.g. `LISTENING` / `ABHÖREN`).
 */
function parseWindowsNetstatListeners(output, targetPort) {
  if (!validPort(targetPort) || typeof output !== 'string') return { ok: false, listeners: [] };
  const listeners = [];
  for (const line of output.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/);
    if (tokens.length < 5 || tokens[0].toUpperCase() !== 'TCP') continue;
    if (!WINDOWS_LISTEN_FOREIGNS.has(tokens[2].toLowerCase())) continue;
    const local = splitHostPort(tokens[1]);
    if (!local || local.port !== targetPort) continue;
    const pidText = tokens[tokens.length - 1];
    if (!/^\d+$/.test(pidText)) return { ok: false, listeners: [] };
    const pid = Number(pidText);
    if (!Number.isSafeInteger(pid) || pid < 0) return { ok: false, listeners: [] };
    listeners.push({ host: normalizeListenHost(local.host), pid });
  }
  return { ok: true, listeners };
}

function splitDotHostPort(raw) {
  const text = String(raw || '').trim();
  const dot = text.lastIndexOf('.');
  if (dot <= 0) return null;
  const portText = text.slice(dot + 1);
  if (!/^\d{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  if (!validPort(port)) return null;
  return { host: text.slice(0, dot), port };
}

/**
 * Parses kernel-wide `netstat -anv -p tcp` output on macOS (sees all UIDs,
 * including root/system listeners that unprivileged `lsof` omits).
 */
function parseDarwinNetstatListeners(output, targetPort) {
  if (!validPort(targetPort) || typeof output !== 'string') return { ok: false, listeners: [] };
  const listeners = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const tokens = rawLine.trim().split(/\s+/);
    if (tokens.length < 6) continue;
    const proto = tokens[0].toLowerCase();
    if (proto !== 'tcp4' && proto !== 'tcp6' && proto !== 'tcp46') continue;
    if (tokens[5].toUpperCase() !== 'LISTEN') continue;
    const local = splitDotHostPort(tokens[3]);
    if (!local || local.port !== targetPort) continue;
    if (tokens.length < 9 || !/^\d+$/.test(tokens[8])) return { ok: false, listeners: [] };
    const pid = Number(tokens[8]);
    if (!Number.isSafeInteger(pid) || pid < 0) return { ok: false, listeners: [] };
    let host = local.host;
    if (host === '*') host = proto === 'tcp4' ? '0.0.0.0' : (proto === 'tcp6' ? '::' : '*');
    listeners.push({ host: normalizeListenHost(host), pid });
  }
  return { ok: true, listeners };
}

function decodeIpv4LeHex(hex) {
  const b0 = parseInt(hex.slice(6, 8), 16);
  const b1 = parseInt(hex.slice(4, 6), 16);
  const b2 = parseInt(hex.slice(2, 4), 16);
  const b3 = parseInt(hex.slice(0, 2), 16);
  return `${b0}.${b1}.${b2}.${b3}`;
}

/** Decodes a little-endian `/proc/net/tcp{,6}` hex address for loopback matching. */
function decodeLinuxHexAddress(hex) {
  const upper = String(hex || '').toUpperCase();
  if (/^[0-9A-F]{8}$/.test(upper)) return decodeIpv4LeHex(upper);
  if (!/^[0-9A-F]{32}$/.test(upper)) return '';
  if (upper === '00000000000000000000000000000000') return '::';
  if (upper === '00000000000000000000000001000000') return '::1';
  if (upper.startsWith('0000000000000000FFFF0000')) {
    return decodeIpv4LeHex(upper.slice(24));
  }
  return 'non-loopback-v6';
}

/** Parses `/proc/net/tcp` or `/proc/net/tcp6` for LISTEN (`0A`) sockets on `targetPort`. */
function parseLinuxProcTcpListeners(text, targetPort) {
  if (!validPort(targetPort) || typeof text !== 'string' || text.length > MAX_LINUX_PROC_BYTES) {
    return { ok: false, listeners: [] };
  }
  const lines = text.split('\n');
  if (!/local_address/.test(lines[0] || '')) return { ok: false, listeners: [] };
  const listeners = [];
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const cells = line.trim().split(/\s+/);
    if (cells.length < 10 || !/^[0-9A-F]+:[0-9A-F]{4}$/i.test(cells[1])
      || !/^[0-9A-F]{2}$/i.test(cells[3]) || !/^\d+$/.test(cells[9])) {
      return { ok: false, listeners: [] };
    }
    if (cells[3].toUpperCase() !== '0A') continue;
    const [addrHex, portHex] = cells[1].split(':');
    if (parseInt(portHex, 16) !== targetPort) continue;
    const inode = cells[9];
    listeners.push({ host: normalizeListenHost(decodeLinuxHexAddress(addrHex)), inode });
  }
  return { ok: true, listeners };
}

function runCommand(execFileImpl, file, args, { timeoutMs, signal }) {
  return new Promise((resolve) => {
    try {
      execFileImpl(file, args, {
        windowsHide: true,
        env: sanitizeSpawnEnv(process.env),
        timeout: timeoutMs,
        maxBuffer: MAX_EXEC_BUFFER_BYTES,
        encoding: 'utf8',
        ...(signal ? { signal } : {}),
      }, (error, stdout) => {
        if (error) {
          resolve({ ok: false, stdout: '' });
          return;
        }
        resolve({ ok: true, stdout: String(stdout || '') });
      });
    } catch (_error) {
      resolve({ ok: false, stdout: '' });
    }
  });
}

async function readLinuxListeners(port, readFileImpl) {
  const listeners = [];
  for (const table of ['tcp', 'tcp6']) {
    let text;
    try {
      text = String(await readFileImpl(`/proc/net/${table}`, 'utf8'));
    } catch (error) {
      if (table === 'tcp6' && error?.code === 'ENOENT') continue;
      return { ok: false, listeners: [] };
    }
    const parsed = parseLinuxProcTcpListeners(text, port);
    if (!parsed.ok) return { ok: false, listeners: [] };
    listeners.push(...parsed.listeners);
  }
  return { ok: true, listeners };
}

async function readLinuxSocketInodesForPids(pids, { readdirImpl, readlinkImpl, signal }) {
  const inodes = new Set();
  for (const pid of pids) {
    if (signal?.aborted) return inodes;
    let entries;
    try {
      entries = await readdirImpl(`/proc/${pid}/fd`);
    } catch (_error) {
      continue;
    }
    if (!Array.isArray(entries)) continue;
    const limit = Math.min(entries.length, MAX_LINUX_FDS_PER_PID);
    for (let i = 0; i < limit; i += 1) {
      let target;
      try {
        target = String(await readlinkImpl(`/proc/${pid}/fd/${entries[i]}`));
      } catch (_error) {
        continue;
      }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match) inodes.add(match[1]);
    }
  }
  return inodes;
}

async function verifyWindowsJobRoots(jobs, index, signal) {
  const verified = [];
  for (const job of jobs) {
    if (signal?.aborted) return [];
    const row = index.byPid.get(job.pid);
    if (!row) continue;
    const startTime = await job.waitForStartTime();
    if (!startTime) continue;
    const expectedMs = windowsTicksToUnixMs(startTime);
    if (expectedMs !== null && row.createdMs !== null) {
      if (row.createdMs === expectedMs) verified.push(job.pid);
      continue;
    }
    if (await job.matchesIdentity()) verified.push(job.pid);
  }
  return verified;
}

async function verifyPosixJobRoots(jobs, signal) {
  const verified = [];
  for (const job of jobs) {
    if (signal?.aborted) return [];
    if (await job.matchesIdentity()) verified.push(job.pid);
  }
  return verified;
}

/**
 * Builds the `isOwnedServer(sessionId, verdict, { signal })` predicate for
 * `createBrowserUseService`.
 */
function createOwnedServerChecker({
  getTracker,
  platform = process.platform,
  execFileImpl = execFile,
  listProcessRowsImpl = listProcessRows,
  readFileImpl = fs.promises.readFile,
  readdirImpl = fs.promises.readdir,
  readlinkImpl = fs.promises.readlink,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  async function resolveOwnedPidSet(jobs, signal) {
    const table = await listProcessRowsImpl({ platform, execFileImpl, timeoutMs, signal });
    if (!table?.ok || !Array.isArray(table.rows) || signal?.aborted) return null;
    const index = indexRows(table.rows);
    const verifiedRoots = platform === 'win32'
      ? await verifyWindowsJobRoots(jobs, index, signal)
      : await verifyPosixJobRoots(jobs, signal);
    if (!verifiedRoots.length || signal?.aborted) return null;
    const expanded = collectDescendants(index, verifiedRoots, { maxPids: MAX_DESCENDANT_PIDS });
    if (!expanded.ok) return null;
    return new Set([...verifiedRoots, ...expanded.pids]);
  }

  return async function isOwnedServer(sessionId, verdict, { signal } = {}) {
    if (signal?.aborted) return false;
    if (!verdict?.allowed || verdict.isLoopback !== true || !validPort(verdict.port) || !verdict.host) {
      return false;
    }
    const tracker = typeof getTracker === 'function' ? getTracker() : null;
    if (!tracker || typeof tracker.getRunningSessionJobs !== 'function') return false;
    const jobs = tracker.getRunningSessionJobs(sessionId);
    if (!Array.isArray(jobs) || jobs.length === 0) return false;

    if (platform === 'linux') {
      const read = await readLinuxListeners(verdict.port, readFileImpl);
      if (!read.ok || signal?.aborted) return false;
      const matching = read.listeners.filter((entry) => listenerMatchesTargetHost(entry.host, verdict.host));
      if (!matching.length) return false;
      const ownedPids = await resolveOwnedPidSet(jobs, signal);
      if (!ownedPids || signal?.aborted) return false;
      const ownedInodes = await readLinuxSocketInodesForPids(ownedPids, { readdirImpl, readlinkImpl, signal });
      if (signal?.aborted) return false;
      return matching.every((entry) => ownedInodes.has(entry.inode));
    }

    if (platform !== 'win32' && platform !== 'darwin') return false;
    const probe = platform === 'win32'
      ? await runCommand(execFileImpl, 'netstat', ['-ano'], { timeoutMs, signal })
      : await runCommand(execFileImpl, 'netstat', ['-anv', '-p', 'tcp'], { timeoutMs, signal });
    if (!probe.ok || signal?.aborted) return false;
    const parsed = platform === 'win32'
      ? parseWindowsNetstatListeners(probe.stdout, verdict.port)
      : parseDarwinNetstatListeners(probe.stdout, verdict.port);
    if (!parsed.ok) return false;
    const matching = parsed.listeners.filter((entry) => listenerMatchesTargetHost(entry.host, verdict.host));
    if (!matching.length) return false;

    const ownedPids = await resolveOwnedPidSet(jobs, signal);
    if (!ownedPids || signal?.aborted) return false;
    return matching.every((entry) => ownedPids.has(entry.pid));
  };
}

module.exports = {
  createOwnedServerChecker,
  decodeLinuxHexAddress,
  listenerMatchesTargetHost,
  normalizeListenHost,
  parseDarwinNetstatListeners,
  parseLinuxProcTcpListeners,
  parseWindowsNetstatListeners,
  windowsTicksToUnixMs,
};
