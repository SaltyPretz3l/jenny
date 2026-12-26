'use strict';

// Connections (MCP) from a phone with Full control (row 277, G16). mcp-discovery-service.js stays the owner and keeps its
// order: a connection is tested, then approved, then switched on. A test of one that starts a program shows the exact
// command first: on the PC that is a dialog, on a phone the command comes back with a digest, and only that digest,
// sent with the phone's check, starts it. A key is never read, asked for or accepted: such a connection says so and is
// finished on the PC.
const crypto = require('node:crypto');
const { remoteError } = require('./remote-errors');
const { cleanText, word } = require('./remote-snapshot-projector');
const { redactExportSecrets } = require('../backend/transcript-export-redaction');

const CONNECTIONS_MAX = 64;
const TOOLS_MAX = 200;
const COMMAND_MAX = 4096;
const TESTS_KEPT = 16;

// The server's address without its query, which can hold a key.
function addressOf(url) {
  try { const { origin, pathname } = new URL(url); return cleanText(`${origin}${pathname}`, 512); } catch { return ''; }
}

// A control or direction mark would make the shown command read differently from the one that runs.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Mn}\p{Me}\p{Co}\p{Cn}\p{Cs}\u115F\u1160\u3164\uFFA0\u2800]/gu;
const exact = (value) => String(value).replace(/\\(?=u\{)/g, '\\\\').replace(HIDDEN, (ch) => `\\u{${ch.codePointAt(0).toString(16).toUpperCase()}}`);
const lineOf = (parts) => parts.map((part) => { const shown = exact(part); return /[\s"]|^$/.test(shown) ? JSON.stringify(shown) : shown; }).join(' ');

// A key typed into the arguments: after `--api-key`, in `TOKEN=…`, in an address, or in a well-known shape. A phone may
// neither read one nor send one, so it is shown as dots, and a connection with one is added on the PC.
const KEY_NAME = /api[-_]?key|access[-_]?key|private[-_]?key|token|secret|passw|pwd|credential|bearer|authorization/i;
const DOTS = '•••';
function withoutKeys(args) {
  return args.map((arg, index) => {
    const text = String(arg);
    const before = String(args[index - 1] ?? '');
    if (/^-{1,2}[^=]+$/.test(before) && KEY_NAME.test(before) && !text.startsWith('-')) return DOTS;
    const named = /^([^=\s?&]+)=([\s\S]+)$/.exec(text);
    if (named && KEY_NAME.test(named[1])) return `${named[1]}=${DOTS}`;
    const plain = text.replace(/([?&;]([^=&;#]+)=)[^&;#]+/g, (whole, start, name) => (KEY_NAME.test(name) ? `${start}${DOTS}` : whole))
      .replace(/(:\/\/)[^/?#@]+@/, `$1${DOTS}@`)
      .replace(/^([^:]*):\s*(\S[\s\S]*)$/, (whole, name) => (KEY_NAME.test(name) ? `${name}: ${DOTS}` : whole));
    // The dots already put in are no value to look at again.
    const rest = plain.replaceAll(DOTS, '""');
    return redactExportSecrets(rest) === rest ? plain : DOTS;
  });
}
const hasKey = (args) => withoutKeys(args).some((shown, index) => shown !== args[index]);

function createRemoteConnectionsAdapter({ backendService } = {}) {
  if (!backendService) throw new TypeError('the connections adapter needs the backend');
  // How each test a phone asked for is going, for this run of Remote Control.
  const tests = new Map();

  function service() {
    const found = backendService.mcpDiscoveryService;
    if (!found) throw remoteError('not_reachable', 'backend');
    return found;
  }

  function noteTest(name, value) {
    tests.delete(name);
    tests.set(name, Object.freeze(value));
    while (tests.size > TESTS_KEPT) tests.delete(tests.keys().next().value);
  }

  // `{ digest, lines }`: every line of the command, or a refusal when it is too long to be shown whole.
  function question(name) {
    const asked = service().stdioQuestion(name);
    if (!asked) return null;
    const lines = [lineOf(withoutKeys([asked.command, ...asked.args]))];
    if (asked.readiness) lines.push(lineOf(withoutKeys(asked.readiness)));
    if (lines.join('\n').length > COMMAND_MAX) throw remoteError('invalid_request', 'command_too_long');
    const variables = asked.env_names.map((entry) => exact(entry)).slice(0, 64);
    const digest = crypto.createHash('sha256').update(JSON.stringify([name, asked.digest, lines, variables])).digest('hex');
    return { digest, configuration: asked.digest, lines, variables };
  }

  async function keyStates() {
    try {
      const status = await service().getMcpAuthStatus();
      return new Map((status?.servers || []).map((row) => [row.name, { needs_key: row.hasAuthBlock === true, has_key: row.configured === true }]));
    } catch { return new Map(); }
  }

  async function list() {
    const state = service().getState();
    const keys = await keyStates();
    return {
      read_only: state.readOnly === true,
      connections: (state.servers || []).slice(0, CONNECTIONS_MAX).map((server) => ({
        name: cleanText(server.name, 64),
        transport: server.transport === 'sse' ? 'sse' : 'stdio',
        state: word(server.status) || 'configured',
        on: server.enabled === true,
        approved: server.builtin === true || server.trust?.status === 'approved',
        builtin: server.builtin === true,
        // Where it goes, never its arguments: they can hold a key the PC's own check did not know.
        target: server.transport === 'sse' ? addressOf(server.url) : cleanText(server.command, 512),
        needs_key: keys.get(server.name)?.needs_key === true,
        has_key: keys.get(server.name)?.has_key === true,
        test: tests.get(server.name) || null,
      })),
    };
  }

  function answered(result) {
    if (result?.ok === true) return { saved: true, applied: true };
    // Written, but the running engine did not take it yet: the PC tries again at its next start.
    if (result?.saved === true) return { saved: true, applied: false };
    const code = word(result?.error?.code);
    if (code === 'server_not_found') throw remoteError('not_found');
    if (code === 'inspection_changed' || code === 'inspection_required') throw remoteError('stale_approval', 'revision');
    throw remoteError('invalid_request', code || 'not_saved');
  }

  function requireServer(name) {
    const server = (service().getState().servers || []).find((row) => row.name === name);
    if (!server) throw remoteError('not_found');
    if (server.builtin === true) throw remoteError('desktop_only');
    return server;
  }

  async function setEnabled(_actor, params) {
    requireServer(params.name);
    return answered(await service().setServerEnabled({ name: params.name, enabled: params.on }));
  }

  function test(_actor, params) {
    requireServer(params.name);
    const asked = question(params.name);
    if (asked && params.digest !== asked.digest) {
      return { state: 'confirm', digest: asked.digest, command: asked.lines, variables: asked.variables };
    }
    if (tests.get(params.name)?.state === 'running') return { state: 'running' };
    noteTest(params.name, { state: 'running', reason: '', tools: [], tools_digest: '' });
    void Promise.resolve()
      .then(() => service().testServer({ name: params.name }, asked ? { confirm: (now) => now?.digest === asked.configuration } : {}))
      .then((result) => {
        const digest = /^[a-f0-9]{64}$/.test(String(result?.tools_digest || '')) ? result.tools_digest : '';
        if (result?.ok !== true || !digest) {
          noteTest(params.name, { state: 'failed', reason: word(result?.error?.code) || 'inspect_unavailable', tools: [], tools_digest: '' });
          return;
        }
        noteTest(params.name, {
          state: 'done', reason: '', tools_digest: digest,
          tools: (Array.isArray(result.tools) ? result.tools : []).slice(0, TOOLS_MAX).map((tool) => cleanText(tool?.name, 128)).filter(Boolean),
        });
      })
      .catch(() => noteTest(params.name, { state: 'failed', reason: 'inspect_unavailable', tools: [], tools_digest: '' }));
    return { state: 'running' };
  }

  // Approves the tools this phone was shown: a test finished since, here or on the PC, may have found others.
  async function approve(_actor, params) {
    requireServer(params.name);
    const shown = tests.get(params.name);
    if (shown?.state !== 'done' || shown.tools_digest !== params.tools_digest) throw remoteError('stale_approval', 'revision');
    const answer = answered(await service().approveServer({ name: params.name }, { toolsDigest: params.tools_digest }));
    tests.delete(params.name);
    return answer;
  }

  async function add(_actor, params) {
    const base = { name: params.name, transport: params.transport };
    const stdio = params.transport === 'stdio';
    if (stdio ? !params.command || params.url !== undefined : !params.url || params.command !== undefined || params.args !== undefined) {
      throw remoteError('invalid_request', 'bad_params');
    }
    if (stdio ? params.needs_key || hasKey([params.command, ...(params.args || [])]) : hasKey([params.url])) {
      throw remoteError('invalid_request', 'key_on_pc');
    }
    const server = stdio ? { ...base, command: params.command, args: params.args || [] }
      : { ...base, url: params.url, ...(params.needs_key ? { auth: { kind: 'bearer' } } : {}) };
    return answered(await service().createServer(server));
  }

  async function remove(_actor, params) {
    requireServer(params.name);
    const answer = answered(await service().removeServer({ name: params.name }));
    tests.delete(params.name);
    return answer;
  }

  const handlers = Object.freeze({
    'connections.list': list,
    'connections.set_enabled': setEnabled,
    'connections.test': test,
    'connections.approve': approve,
    'connections.add': add,
    'connections.remove': remove,
  });
  return Object.freeze({ handlers });
}

module.exports = { createRemoteConnectionsAdapter };
