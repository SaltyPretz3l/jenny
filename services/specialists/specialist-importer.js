'use strict';

// Row 257 Wave 5: reads Claude Code agent files the owner picked and turns them into specialists, one way. It opens
// only the picked `*.md` files, or the `*.md` files directly inside a picked folder: never a sub-folder, never another
// name, so nothing else kept under `.claude` (credentials included) is touched. It writes nothing there. What an
// import would do is worked out first and shown; the owner then saves that, and the copy still has to be approved.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { readDurableBytes } = require('../shared/durable-fs');
const { LIMITS, normalizeDefinition, readFrontmatter, slugOf } = require('./specialist-definition');
const { MAX_FILES } = require('./specialist-files');

const AGENT_FILE_RE = /\.md$/iu;
// Claude Code tool names -> Jenny's. A name that is not here has no equal a helper may have.
const TOOL_NAMES = Object.freeze({ read: ['read_file'], grep: ['grep_search'], glob: ['glob_files'], ls: ['list_dir'],
  edit: ['edit_file'], multiedit: ['edit_file'], write: ['write_file'], websearch: ['web_search'], webfetch: ['fetch_url'],
  lsp: ['lsp'] });
const WRITERS = new Set(['edit_file', 'write_file']);
const EFFORTS = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
const MEMORY = new Set(['user', 'project', 'local']);
const READ_KEYS = new Set(['name', 'description', 'tools', 'disallowedTools', 'skills', 'mcpServers', 'effort', 'maxTurns', 'memory', 'model']);

const words = (value) => (Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [])
  .filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean);
const present = (value) => value !== undefined && value !== null && value !== '';

function mapTools(names) {
  const mapped = new Set();
  const dropped = [];
  for (const name of names) {
    // `Bash(git *)` names a tool with a pattern; the pattern has no equal here.
    const own = TOOL_NAMES[name.toLowerCase()] || (/^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_.-]+$/u.test(name) ? [name] : null);
    if (own) own.forEach((tool) => mapped.add(tool)); else dropped.push(name.slice(0, 80));
  }
  return { tools: [...mapped], dropped };
}

/** One agent file's fields as a specialist: `{ fields, dropped: [{ field, names?, reason }] }`. */
function convert(source, fileName) {
  const dropped = [];
  const drop = (field, reason, names = null) => dropped.push({ field: String(field).slice(0, 64), reason, ...(names?.length ? { names } : {}) });
  const fields = { id: slugOf(present(source.name) ? String(source.name) : fileName), name: present(source.name) ? String(source.name) : '',
    description: present(source.description) ? String(source.description) : '' };
  if (present(source.tools)) {
    const { tools, dropped: unknown } = mapTools(words(source.tools));
    fields.tools = tools;
    fields.mode = tools.some((tool) => WRITERS.has(tool)) ? 'write' : 'read';
    if (unknown.length) drop('tools', 'no_equal', unknown);
  }
  if (present(source.disallowedTools)) {
    const { tools, dropped: unknown } = mapTools(words(source.disallowedTools));
    if (tools.length) fields.disallowedTools = tools;
    // Jenny never gives a helper these, so not listing them loses nothing.
    if (unknown.length) drop('disallowedTools', 'never_given', unknown);
  }
  if (present(source.skills)) fields.skills = words(source.skills);
  if (present(source.mcpServers)) {
    const list = Array.isArray(source.mcpServers) ? source.mcpServers : [];
    fields.mcpServers = words(list);
    // A server written out in the file can hold a token, so its text is never read into the preview.
    if (list.length !== fields.mcpServers.length || !Array.isArray(source.mcpServers)) drop('mcpServers', 'inline_server');
  }
  if (present(source.model) && String(source.model).toLowerCase() !== 'inherit') drop('model', 'other_model', [String(source.model).slice(0, 80)]);
  if (Object.hasOwn(EFFORTS, String(source.effort))) fields.effort = EFFORTS[source.effort]; else if (present(source.effort)) drop('effort', 'no_equal');
  if (Number.isInteger(source.maxTurns) && source.maxTurns > 0) fields.maxTurns = Math.min(source.maxTurns, LIMITS.maxTurns);
  else if (present(source.maxTurns)) drop('maxTurns', 'no_equal');
  if (MEMORY.has(source.memory)) fields.memoryScope = source.memory; else if (present(source.memory)) drop('memory', 'no_equal');
  for (const key of Object.keys(source)) if (!READ_KEYS.has(key)) drop(key, 'not_supported');
  return { fields, dropped };
}

function readPicked(target) {
  const file = path.basename(target);
  if (!AGENT_FILE_RE.test(file)) return { file, ok: false, code: 'not_markdown' };
  let bytes;
  try { bytes = readDurableBytes(target, { maxBytes: LIMITS.fileBytes, verifyPathIdentity: true, invalidFileError: 'unsafe_file' }); }
  catch (error) { return { file, ok: false, code: error?.message === 'unsafe_file' ? 'unsafe_path' : 'too_large' }; }
  if (!bytes) return { file, ok: false, code: 'missing' };
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (_error) { return { file, ok: false, code: 'not_text' }; }
  const read = readFrontmatter(text);
  if (!read.ok) return { file, ok: false, code: read.code };
  const { fields, dropped } = convert(read.fields, file.slice(0, -3));
  const parsed = normalizeDefinition(fields, read.body, {});
  if (!parsed.ok) return { file, ok: false, code: parsed.code, field: parsed.field || null, dropped };
  return { file, ok: true, fields, instructions: read.body, definition: parsed.definition, dropped };
}

function filesIn(folder) {
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return [];
  return fs.readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isFile() && AGENT_FILE_RE.test(entry.name))
    .map((entry) => path.join(folder, entry.name)).sort();
}

/** Holds the last preview, so what is saved is what was shown. */
function createSpecialistImporter({ registry, randomId = () => crypto.randomUUID() }) {
  let held = null;
  function preview(picked, { folder = false } = {}) {
    let targets;
    try { targets = folder ? filesIn(picked[0]) : picked; } catch (_error) { return { ok: false, code: 'unreadable' }; }
    if (!targets.length) return { ok: false, code: 'no_files' };
    if (targets.length > MAX_FILES) return { ok: false, code: 'too_many' };
    held = { token: randomId(), items: targets.map(readPicked) };
    return { ok: true, token: held.token, items: held.items };
  }
  /** Saves the chosen previews as new files that are not approved. One that cannot be saved does not stop the rest. */
  function save({ token, picks, origin, projectId }) {
    if (!held || token !== held.token) return { ok: false, code: 'expired' };
    if (!Array.isArray(picks) || !picks.length || !picks.every((index) => held.items[index]?.ok)) return { ok: false, code: 'bad_request' };
    const results = [...new Set(picks)].map((index) => {
      const { file, fields, instructions } = held.items[index];
      const saved = registry.save({ origin, projectId, fields, instructions, approve: false });
      return { file, ok: saved.ok, ...(saved.ok ? { ref: saved.ref } : { code: saved.code, field: saved.field || null }) };
    });
    return { ok: true, results };
  }
  return Object.freeze({ preview, save });
}

module.exports = { createSpecialistImporter };
