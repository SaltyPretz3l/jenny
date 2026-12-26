'use strict';

// Row 257 Wave 5 (D9): what one specialist file says. The file is Markdown with YAML frontmatter and is untrusted
// project content (a model can write it), so the key set is closed, every value is bounded, and a field this version
// does not know is an error the owner sees, never a silent default. Pure: no disk, no trust, no authority.

const { createHash } = require('node:crypto');
const { parseHookList } = require('../workspace-project-hooks-schema');
const { AUTOMATIC_REASONING_EFFORT, CANONICAL_REASONING_EFFORTS } = require('../../shared/reasoning-effort-profiles');

const LIMITS = Object.freeze({
  fileBytes: 32 * 1024, name: 80, description: 1024, instructions: 24 * 1024, list: 64, servers: 16, maxTurns: 200,
  yamlNodes: 512, yamlDepth: 6,
});
const ORIGINS = Object.freeze(['builtin', 'project', 'personal']);
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const TOOL_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/u;
const SKILL_RE = /^(?:(?:bundled|user|project)\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*){0,3}$/u;
const SERVER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;
const MODEL_RE = /^[A-Za-z0-9._:/@+-]{1,200}$/u;
const KEYS = Object.freeze(['id', 'name', 'description', 'tools', 'disallowedTools', 'skills', 'mcpServers', 'model',
  'effort', 'mode', 'memoryScope', 'maxTurns', 'hooks', 'context']);
// A pick: a full reference, or the bare id a model names.
const SPECIALIST_PICK_RE = /^(?:(?:builtin|project|personal)\.)?[a-z0-9][a-z0-9_-]{0,63}$/u;
const HIDDEN_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

const refusal = (code, field = null) => ({ ok: false, code, field });
const plain = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const absent = (value) => value === undefined || value === null;

/** A stable id from a file name or a title, or '' when nothing usable is left. */
function slugOf(text) {
  return String(text || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/-+/gu, '-')
    .replace(/^[-_]+|[-_]+$/gu, '').slice(0, 64);
}

// YAML aliases can make a small file enormous once walked, so the parsed value is counted, not only its text.
function bounded(value, state = { nodes: 0 }, depth = 0) {
  state.nodes += 1;
  if (state.nodes > LIMITS.yamlNodes || depth > LIMITS.yamlDepth) return false;
  if (!value || typeof value !== 'object') return true;
  return Object.values(value).every((entry) => bounded(entry, state, depth + 1));
}

function split(text) {
  const source = text.replace(/\r\n?/gu, '\n').replace(/^\uFEFF/u, '');
  if (!source.startsWith('---\n')) return null;
  const end = source.indexOf('\n---', 3);
  if (end < 0 || !/^\n---[ \t]*(?:\n|$)/u.test(source.slice(end))) return null;
  const bodyAt = source.indexOf('\n', end + 1);
  return { head: end <= 3 ? '' : source.slice(4, end), body: bodyAt < 0 ? '' : source.slice(bodyAt + 1) };
}

/** -> `{ ok, fields, body }`: the raw frontmatter mapping (any keys) and the Markdown under it. */
function readFrontmatter(text) {
  const parts = split(text);
  if (!parts) return refusal('no_frontmatter');
  let fields;
  try {
    const yaml = require('js-yaml'); // loaded only when a specialist file is read
    fields = yaml.load(parts.head, { schema: yaml.CORE_SCHEMA });
  } catch (_error) {
    return refusal('bad_yaml');
  }
  if (absent(fields)) fields = {};
  if (!plain(fields) || !bounded(fields)) return refusal('bad_yaml');
  return { ok: true, fields, body: parts.body };
}

// One line of owner-readable text: trimmed, hidden characters out, never longer than `max` code points.
function line(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.replace(HIDDEN_RE, ' ').replace(/ {2,}/gu, ' ').trim();
  return Array.from(text).length <= max ? text : null;
}

// A list written as YAML or as one comma-separated line. `null` (absent) and `[]` (none) mean different things.
function names(value, pattern, max) {
  if (absent(value)) return { value: null };
  const raw = typeof value === 'string' ? value.split(',').map((part) => part.trim()).filter(Boolean) : value;
  if (!Array.isArray(raw) || raw.length > max || !raw.every((name) => typeof name === 'string' && pattern.test(name))) return null;
  return { value: [...new Set(raw)] };
}
const oneOf = (value, allowed) => (absent(value) ? '' : allowed.includes(value) ? value : null);

const READERS = Object.freeze({
  name: (value, { id }) => (absent(value) ? id : line(value, LIMITS.name) || null),
  description: (value) => line(value, LIMITS.description) || null,
  tools: (value) => names(value, TOOL_RE, LIMITS.list),
  disallowedTools: (value) => names(value, TOOL_RE, LIMITS.list),
  skills: (value) => names(value, SKILL_RE, LIMITS.list),
  // Names of servers the owner already added; a server is never defined or started from a specialist file.
  mcpServers: (value) => names(value, SERVER_RE, LIMITS.servers),
  model: (value) => (absent(value) || value === 'inherit' ? '' : typeof value === 'string' && MODEL_RE.test(value) ? value : null),
  effort: (value) => oneOf(value, [AUTOMATIC_REASONING_EFFORT, ...CANONICAL_REASONING_EFFORTS]),
  mode: (value) => oneOf(value, ['read', 'write']),
  memoryScope: (value) => oneOf(value, ['user', 'project', 'local']),
  maxTurns: (value) => (absent(value) ? 0 : Number.isSafeInteger(value) && value >= 1 && value <= LIMITS.maxTurns ? value : null),
  context: (value) => oneOf(value, ['fork']),
});

/**
 * One specialist from its frontmatter mapping and body.
 * @returns {{ ok: true, definition: object } | { ok: false, code: string, field: string|null }}
 */
function normalizeDefinition(fields, body, { fallbackId = '' } = {}) {
  const unknown = Object.keys(fields).find((key) => !KEYS.includes(key));
  if (unknown !== undefined) return refusal('unknown_field', line(unknown, 40) || 'field');
  const id = absent(fields.id) ? fallbackId : fields.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) return refusal('bad_field', 'id');
  const definition = { id };
  for (const [key, read] of Object.entries(READERS)) {
    const value = read(fields[key], definition);
    if (value === null) return refusal(key === 'description' && absent(fields[key]) ? 'missing_field' : 'bad_field', key);
    definition[key] = value && typeof value === 'object' ? value.value : value;
  }
  definition.disallowedTools ||= [];
  const hooks = absent(fields.hooks) ? { ok: true, hooks: [] } : parseHookList(fields.hooks);
  if (!hooks.ok) return refusal('bad_field', 'hooks');
  definition.hooks = hooks.hooks;
  const instructions = String(body || '').trim();
  if (!instructions) return refusal('missing_field', 'instructions');
  if (instructions.includes('\u0000') || Buffer.byteLength(instructions, 'utf8') > LIMITS.instructions) {
    return refusal('bad_field', 'instructions');
  }
  return { ok: true, definition: Object.freeze({ ...definition, instructions }) };
}

/** The definition in exactly these bytes, with their digest: what is approved is what is parsed. */
function parseDefinition(bytes, { fallbackId = '' } = {}) {
  if (bytes.length > LIMITS.fileBytes) return refusal('too_large');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch (_error) { return refusal('bad_encoding'); }
  const read = readFrontmatter(text);
  const parsed = read.ok ? normalizeDefinition(read.fields, read.body, { fallbackId }) : read;
  return { ...parsed, sha256: sha256(bytes), text };
}

/** The file for a definition: only the fields that say something, in one order. */
function serializeDefinition(definition) {
  const yaml = require('js-yaml');
  const keep = (value) => value !== '' && value !== 0 && value !== null && value !== undefined;
  const head = {};
  for (const key of KEYS) {
    const value = definition[key];
    if (!keep(value) || (Array.isArray(value) && !value.length && ['disallowedTools', 'hooks'].includes(key))) continue;
    head[key] = value;
  }
  return `---\n${yaml.dump(head, { schema: yaml.CORE_SCHEMA, lineWidth: -1, noRefs: true })}---\n\n${definition.instructions.trim()}\n`;
}

// `origin.id`: the one name for a specialist everywhere (an id never holds a dot, so it cannot be read two ways).
const refOf = (origin, id) => `${origin}.${id}`;
function parseRef(value) {
  const at = typeof value === 'string' ? value.indexOf('.') : -1;
  const origin = at > 0 ? value.slice(0, at) : '';
  const id = at > 0 ? value.slice(at + 1) : '';
  return ORIGINS.includes(origin) && ID_RE.test(id) ? { origin, id } : null;
}

module.exports = { ID_RE, LIMITS, MODEL_RE, SPECIALIST_PICK_RE, normalizeDefinition, parseDefinition, parseRef, readFrontmatter,
  refOf, serializeDefinition, sha256, slugOf };
