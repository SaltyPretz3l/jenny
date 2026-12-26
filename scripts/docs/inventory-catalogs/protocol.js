'use strict';

// Text parser for the frozenset method tables in sidecar/protocol.py and
// sidecar/ai/host_policy.py, plus the json-rpc-methods catalog renderer.
// Parsed as text so the generator never spawns Python.

const { cmp, code, renderCatalog, table } = require('./common');

const IDENT = /^[A-Z_][A-Z0-9_]*$/;
const STRING_CONSTANT = /^([A-Z][A-Z0-9_]*)\s*=\s*"([^"\n]*)"\s*$/;
const SET_HEAD = /^([A-Z][A-Z0-9_]*)\s*(?::[^=\n]+)?=\s*frozenset\(\s*\{([^}]*)\}\s*\)/gm;

function stripComments(text) {
  return text.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, '$1')).join('\n');
}

function parseConstants(cleanText) {
  const constants = new Map();
  for (const line of cleanText.split('\n')) {
    const match = STRING_CONSTANT.exec(line.trim());
    if (match) constants.set(match[1], match[2]);
  }
  return constants;
}

function parseMember(token, constants, setName) {
  const quoted = /^(["'])(.*)\1$/.exec(token);
  if (quoted) return { constant: null, method: quoted[2] };
  if (IDENT.test(token)) {
    if (!constants.has(token)) {
      throw new Error(`protocol parse: ${setName} names ${token}, which is not a string constant in the same file`);
    }
    return { constant: token, method: constants.get(token) };
  }
  throw new Error(`protocol parse: ${setName} has an item this parser does not read: ${token}`);
}

// onlyNames, when given, limits parsing to those set names. Returns { constants: Map(name -> method), sets: [{name, members: [{constant, method}]}],
// unlisted: method strings of *_METHOD constants that no set names }.
function parseProtocolSets(text, onlyNames = null) {
  const cleanText = stripComments(text);
  const constants = parseConstants(cleanText);
  const sets = [];
  const listed = new Set();
  for (const match of cleanText.matchAll(SET_HEAD)) {
    if (onlyNames && !onlyNames.includes(match[1])) continue;
    const tokens = match[2].split(',').map((token) => token.trim()).filter(Boolean);
    const members = tokens.map((token) => parseMember(token, constants, match[1]));
    for (const member of members) if (member.constant) listed.add(member.constant);
    sets.push({ name: match[1], members });
  }
  const unlisted = [];
  for (const [name, method] of constants) {
    if (name.endsWith('_METHOD') && !listed.has(name)) unlisted.push(method);
  }
  return { constants, sets, unlisted };
}

const DEFAULT_SET_DIRECTIONS = Object.freeze({
  INBOUND_VERSIONED_REQUEST_METHODS: 'Shell to sidecar: requests that carry the API version',
  ALLOWED_NOTIFICATION_METHODS: 'Sidecar to shell: the methods the sidecar may emit (notifications, plus the reverse request tool.request_approval)',
  HOST_ALLOWED_RPC_METHODS: 'Shell to sidecar: the only requests a hosted sidecar answers',
});

function setSection(set, directions, byMethod) {
  const direction = directions[set.name] || 'not stated in source';
  const rows = set.members.map((member) => [code(member.method), code(member.constant || byMethod.get(member.method))]);
  return [`## ${set.name}`, '', `Direction: ${direction}.`, '', `Methods: ${set.members.length}`, '', table(['Method', 'Constant'], rows)].join('\n');
}

function renderJsonRpcMethods({ protocolText, hostPolicyText, setDirections = DEFAULT_SET_DIRECTIONS }) {
  const protocol = parseProtocolSets(protocolText);
  const host = parseProtocolSets(hostPolicyText, ['HOST_ALLOWED_RPC_METHODS']);
  const sets = [...protocol.sets, ...host.sets];
  const unique = new Set();
  for (const set of sets) for (const member of set.members) unique.add(member.method);
  for (const method of protocol.unlisted) unique.add(method);
  const byMethod = new Map([...protocol.constants].map(([name, method]) => [method, name]));
  const blocks = [
    `Methods: ${unique.size} distinct across ${sets.length} sets. Methods in a set may also appear in another set.`,
    ...sets.map((set) => setSection(set, setDirections, byMethod)),
  ];
  const unlisted = [...protocol.unlisted].sort(cmp);
  blocks.push([
    '## Defined but in no set',
    '',
    'Method constants in `sidecar/protocol.py` that no set above names. These are unversioned inbound notifications, desktop-only requests and private peers; the comment beside each constant in the source says which.',
    '',
    `Methods: ${unlisted.length}`,
    '',
    table(['Method', 'Constant'], unlisted.map((method) => [code(method), code(byMethod.get(method))])),
  ].join('\n'));
  return renderCatalog({
    name: 'json-rpc-methods',
    title: 'JSON-RPC methods catalog',
    intro: 'Every JSON-RPC method the Electron shell and the Python sidecar exchange, grouped by the set that names it.',
    sources: ['sidecar/protocol.py', 'sidecar/ai/host_policy.py'],
    blocks,
  });
}

module.exports = { DEFAULT_SET_DIRECTIONS, parseProtocolSets, renderJsonRpcMethods };
