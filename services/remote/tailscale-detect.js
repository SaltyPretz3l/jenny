'use strict';

// The passive Tailscale detector for Desktop Remote Control (row 229). Jenny
// never installs Tailscale and never changes its configuration: when asked,
// this reads exactly two status commands (`status --json` and
// `serve status --json`) and reports what it found plus the command the owner
// could run themselves.
//
// - No shell: execFile with an argument array, a timeout and an output cap.
// - Nothing is cached, polled or written; one call is one probe.
// - `serve` shares the port with the owner's tailnet; `funnel` publishes the
//   same entry to the public internet (T13), so it is reported and the caller
//   refuses that origin.
// - Only BackendState and Self.DNSName are read from `status --json`. Peers,
//   user names, addresses and keys are never read, kept or returned.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { REMOTE_LIMITS } = require('./remote-limits');
const { remoteError } = require('./remote-errors');

const DNS_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const DNS_NAME_MAX = 253;
const WIN_DRIVE_ABSOLUTE_RE = /^[A-Za-z]:[\\/]/;
const SERVE_KEY_RE = /^(.+):(\d{1,5})$/;
const BY_NAME = 'tailscale';

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function windowsInstallDir(env, variable) {
  const base = env && typeof env[variable] === 'string' ? env[variable] : '';
  if (!WIN_DRIVE_ABSOLUTE_RE.test(base)) return null;
  return path.win32.join(base, 'Tailscale', 'tailscale.exe');
}

// Fixed well-known install locations for a platform. The bare name on PATH is
// tried before these by the caller.
function candidatePaths({ platform, env } = {}) {
  if (platform === 'win32') {
    return ['ProgramFiles', 'ProgramFiles(x86)']
      .map((variable) => windowsInstallDir(env, variable))
      .filter(Boolean);
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/usr/local/bin/tailscale',
      '/opt/homebrew/bin/tailscale',
    ];
  }
  return ['/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale'];
}

// One command, never a rejection: { ok, missing, stdout }.
function run(execFile, file, args, options) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      execFile(file, args, options, (err, stdout) => {
        if (err) {
          done({ ok: false, missing: err.code === 'ENOENT', stdout: '' });
          return;
        }
        done({ ok: true, missing: false, stdout: String(stdout || '') });
      });
    } catch {
      done({ ok: false, missing: true, stdout: '' });
    }
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function cleanDnsName(value) {
  if (typeof value !== 'string' || value.length > DNS_NAME_MAX + 1) return '';
  const name = value.replace(/\.$/, '').toLowerCase();
  if (name.length > DNS_NAME_MAX) return '';
  return DNS_NAME_RE.test(name) ? name : '';
}

// -> { running, dnsName } or null when the output is not the expected shape.
function parseStatus(text) {
  const data = parseJson(text);
  if (!isPlainObject(data) || typeof data.BackendState !== 'string') return null;
  const self = isPlainObject(data.Self) ? data.Self : {};
  return {
    running: data.BackendState === 'Running',
    dnsName: cleanDnsName(self.DNSName),
  };
}

function proxyMatchesPort(proxy, port) {
  if (typeof proxy !== 'string') return false;
  return proxy === `http://127.0.0.1:${port}`
    || proxy === `http://127.0.0.1:${port}/`
    || proxy === `http://localhost:${port}`
    || proxy === `http://localhost:${port}/`;
}

function entryProxiesRoot(entry, port) {
  if (!isPlainObject(entry) || !isPlainObject(entry.Handlers)) return false;
  if (!hasOwn(entry.Handlers, '/')) return false;
  const handler = entry.Handlers['/'];
  return isPlainObject(handler) && proxyMatchesPort(handler.Proxy, port);
}

function tcpPortIsHttps(tcp, tcpPort) {
  if (!isPlainObject(tcp) || !hasOwn(tcp, tcpPort)) return false;
  const row = tcp[tcpPort];
  return isPlainObject(row) && row.HTTPS === true;
}

function originFor(dnsName, tcpPort) {
  return tcpPort === '443' ? `https://${dnsName}` : `https://${dnsName}:${tcpPort}`;
}

// -> { active, httpsOrigin, funnel } or null when the output is not an object.
// An entry published through Funnel wins over a private one: the caller must
// see the public exposure.
function parseServe(text, dnsName, port) {
  const data = parseJson(text);
  if (!isPlainObject(data)) return null;
  const none = { active: false, httpsOrigin: '', funnel: false };
  if (!dnsName || !isPlainObject(data.Web)) return none;
  const funnelMap = isPlainObject(data.AllowFunnel) ? data.AllowFunnel : {};
  let chosen = null;
  for (const key of Object.keys(data.Web)) {
    const match = SERVE_KEY_RE.exec(key);
    if (!match || match[1].toLowerCase() !== dnsName) continue;
    const tcpPort = String(Number(match[2]));
    if (!tcpPortIsHttps(data.TCP, tcpPort)) continue;
    if (!entryProxiesRoot(data.Web[key], port)) continue;
    const funnel = hasOwn(funnelMap, key) && funnelMap[key] === true;
    if (!chosen || (funnel && !chosen.funnel)) {
      chosen = { active: true, httpsOrigin: originFor(dnsName, tcpPort), funnel };
    }
  }
  return chosen || none;
}

function validPort(port) {
  return Number.isInteger(port)
    && port >= REMOTE_LIMITS.MIN_PORT
    && port <= REMOTE_LIMITS.MAX_PORT;
}

function result(fields) {
  return {
    installed: fields.installed === true,
    running: fields.running === true,
    dns_name: fields.dns_name || '',
    serve: {
      active: fields.serveActive === true,
      https_origin: fields.serveActive === true ? fields.httpsOrigin || '' : '',
    },
    funnel: fields.funnel === true,
    command: fields.command,
    reason: fields.reason || '',
  };
}

async function detectTailscale({
  port,
  execFile = childProcess.execFile,
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
  timeoutMs = REMOTE_LIMITS.TAILSCALE_TIMEOUT_MS,
} = {}) {
  if (!validPort(port)) throw remoteError('invalid_request', 'bad_port');
  const command = `tailscale serve --bg http://127.0.0.1:${port}`;
  const options = {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: REMOTE_LIMITS.TAILSCALE_OUTPUT_MAX_BYTES,
  };

  // The bare name first, so PATH wins; a fixed location is only tried when it
  // exists on disk.
  const candidates = [BY_NAME, ...candidatePaths({ platform, env }).filter((p) => existsSync(p))];
  let binary = '';
  let statusRun = null;
  for (const file of candidates) {
    const attempt = await run(execFile, file, ['status', '--json'], options);
    if (attempt.missing) continue;
    binary = file;
    statusRun = attempt;
    break;
  }
  if (!binary) return result({ command, reason: 'not_installed' });

  const status = statusRun.ok ? parseStatus(statusRun.stdout) : null;
  if (!status) return result({ installed: true, command, reason: 'probe_failed' });
  if (!status.running) {
    return result({ installed: true, dns_name: status.dnsName, command, reason: 'not_running' });
  }

  const base = { installed: true, running: true, dns_name: status.dnsName, command };
  const serveRun = await run(execFile, binary, ['serve', 'status', '--json'], options);
  const serve = serveRun.ok ? parseServe(serveRun.stdout, status.dnsName, port) : null;
  if (!serve) return result({ ...base, reason: 'probe_failed' });

  let reason = '';
  if (serve.funnel) reason = 'funnel_on';
  else if (!serve.active) reason = 'serve_not_configured';
  return result({
    ...base,
    serveActive: serve.active,
    httpsOrigin: serve.httpsOrigin,
    funnel: serve.funnel,
    reason,
  });
}

module.exports = { detectTailscale, candidatePaths };
