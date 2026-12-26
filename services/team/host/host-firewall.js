'use strict';

// What the owner needs to say to the PC's own firewall so a joiner can reach the host this Jenny runs (row 218,
// TEAM_EASY_JOIN "C. Firewall help"), for the host state's `firewall`. Main process only.
//
// Jenny never runs a firewall command and never asks for administrator rights: it reads two things and shows the command
// for the owner to copy. On Windows that is one PowerShell line. On Linux it reads `/etc/ufw/ufw.conf` (ufw is on when it
// has `ENABLED=yes`) and asks `systemctl is-active firewalld` (execFile, no shell, 2 s). Detection runs once per host
// start, after `ready`, and its result is cached; before it ends, the state is the "cannot tell" one.

const { execFile: nodeExecFile } = require('node:child_process');
const fsPromises = require('node:fs/promises');

const { PAIR_PORT } = require('../../../server/team/pairing/pair-code');

const UFW_CONF = '/etc/ufw/ufw.conf';
const PROBE_TIMEOUT_MS = 2_000;
const UFW_ON = /^\s*ENABLED\s*=\s*yes\s*$/imu;

// The home and office ranges: the pairing port answers on this PC's local address only, for under ten minutes, but a
// Linux rule stays, so it lets in what Windows' LocalSubnet would and not the internet (JB-585).
const LOCAL_NETS = '10.0.0.0/8 172.16.0.0/12 192.168.0.0/16';

/** The command text for one tool, with the host's own direct port and the pairing port. */
function commandText(tool, port) {
  if (tool === 'windows') {
    // Two rules: the team's port from anywhere (an internet join uses it), the pairing port from this network only.
    return `New-NetFirewallRule -DisplayName "Jenny team" -Direction Inbound -Protocol UDP -LocalPort ${port} -Action Allow; `
      + `New-NetFirewallRule -DisplayName "Jenny team pairing" -Direction Inbound -Protocol UDP -LocalPort ${PAIR_PORT} -RemoteAddress LocalSubnet -Action Allow`;
  }
  if (tool === 'ufw') {
    return `sudo ufw allow ${port}/udp; for net in ${LOCAL_NETS}; do sudo ufw allow from $net to any port ${PAIR_PORT} proto udp; done`;
  }
  return `sudo firewall-cmd --permanent --add-port=${port}/udp; for net in ${LOCAL_NETS}; do sudo firewall-cmd --permanent `
    + `--add-rich-rule="rule family=ipv4 source address=$net port port=${PAIR_PORT} protocol=udp accept"; done; sudo firewall-cmd --reload`;
}

// 'on' | 'off' | 'unreadable' for ufw: a missing config means ufw is not installed (off); any other failure cannot be read.
async function ufwState(readFile) {
  try {
    return UFW_ON.test(String(await readFile(UFW_CONF, 'utf8'))) ? 'on' : 'off';
  } catch (error) {
    return error && error.code === 'ENOENT' ? 'off' : 'unreadable';
  }
}

// 'on' | 'off' | 'unreadable' for firewalld, from what `systemctl is-active firewalld` prints (it exits non-zero when not active).
function firewalldState(execFile) {
  return new Promise((resolve) => {
    try {
      execFile('systemctl', ['is-active', 'firewalld'], { timeout: PROBE_TIMEOUT_MS, shell: false, windowsHide: true, encoding: 'utf8' },
        (error, stdout) => {
          const out = String(stdout ?? error?.stdout ?? '').trim();
          if (out === 'active') resolve('on');
          else if (out === 'inactive' || out === 'unknown' || out === 'failed') resolve('off');
          else resolve('unreadable');
        });
    } catch { resolve('unreadable'); }
  });
}

/** `{ tool, active }`: windows is never read; on Linux the tool that is on, or `{ tool: null, active: false | null }`. */
async function detectFirewall({ platform = process.platform, readFile = fsPromises.readFile, execFile = nodeExecFile } = {}) {
  if (platform === 'win32') return { tool: 'windows', active: null };
  if (platform !== 'linux') return { tool: null, active: null };
  const ufw = await ufwState(readFile);
  if (ufw === 'on') return { tool: 'ufw', active: true };
  const firewalld = await firewalldState(execFile);
  if (firewalld === 'on') return { tool: 'firewalld', active: true };
  return { tool: null, active: ufw === 'off' && firewalld === 'off' ? false : null };
}

/** The host state's `firewall`: null unless there is a direct port on win32 or linux. `detected` null is "not read yet". */
function firewallView({ platform, directPort, detected = null }) {
  if (!Number.isSafeInteger(directPort) || (platform !== 'win32' && platform !== 'linux')) return null;
  const ports = [directPort, PAIR_PORT];
  const command = (tool) => ({ tool, text: commandText(tool, directPort) });
  if (platform === 'win32') return { platform, tool: 'windows', active: null, ports, commands: [command('windows')] };
  const tool = detected?.tool ?? null;
  const active = detected ? detected.active : null;
  let commands = [command('ufw'), command('firewalld')];
  if (tool) commands = [command(tool)];
  else if (active === false) commands = [];
  return { platform, tool, active, ports, commands };
}

/**
 * The cached detection for one controller: it reads once for each host start, when the supervisor says running, then
 * calls `onChange` (a push) if what it learned differs. deps: `platform`, `supervisor` (onState), `probe` ({ readFile,
 * execFile } seams), `onChange()`, `say(level, event, fields)`.
 */
function createHostFirewall({ platform, supervisor, probe = {}, onChange = () => {}, say = () => {} }) {
  let detected = null;
  let readFor = null; // the `since` of the run last read
  if (platform === 'linux') {
    supervisor.onState((snapshot) => {
      if (!snapshot || snapshot.state !== 'running' || readFor === snapshot.since) return;
      readFor = snapshot.since;
      detectFirewall({ platform, ...probe }).then((result) => {
        detected = result;
        say('INFO', 'team.host.firewall_read', { tool: result.tool ?? 'none', active: result.active });
        onChange();
      }, () => { say('WARN', 'team.host.firewall_read_failed'); });
    });
  }
  return Object.freeze({ view: (directPort) => firewallView({ platform, directPort, detected }) });
}

module.exports = { createHostFirewall, detectFirewall, firewallView };
