'use strict';

/**
 * services/skills/skills-serializer.js
 *
 * Pure validation and safe single-line YAML serialization for Row 281
 * ("Save what worked as a skill"). Output round-trips identically through both
 * Node's lightweight parser (`skills-frontmatter.js`) and Python's
 * `yaml.safe_load` (`builder_shared.py`), never writes `always: true` of its
 * own, and defaults saved skills to explicit-only (`autoIndex: false`). An
 * edit keeps every line of a hand-written header that it did not change
 * (JB-697).
 */

const { normalizeString } = require('../shared/normalize');
const { parseFrontmatter, splitFrontmatter } = require('./skills-frontmatter');
const { MAX_SKILL_METADATA_BYTES, SKILL_COMMAND_PATTERN } = require('./skills-scope-scanner');

const MAX_SKILL_NAME_CHARS = 80;
const MAX_SKILL_DESCRIPTION_CHARS = 240;
const MAX_SKILL_WHEN_TO_USE_CHARS = 240;
const MAX_ALLOWED_TOOLS = 64;

const RESERVED_SKILL_COMMANDS = Object.freeze(new Set([
  'help', 'context', 'compact', 'note', 'remember', 'forget', 'memory',
  'image', 'handoff', 'linked', 'activity', 'save-skill',
]));

// A tool, or a tool with a pattern: `Bash(git:*)`.
const SAFE_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}(?:\([^()"'\\\r\n]{1,120}\))?$/;
const YAML_PLAIN_SAFE_RE = /^[A-Za-z][A-Za-z0-9 _./()-]*$/;
const YAML_RESERVED_WORDS = new Set(['true', 'false', 'yes', 'no', 'on', 'off', 'null', '~']);

function stripControlChars(value, replacement = '') {
  let out = '';
  const text = String(value ?? '');
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      out += replacement;
    } else {
      out += text[i];
    }
  }
  return out;
}

function singleLine(value) {
  return stripControlChars(value, ' ').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function slugifySkillCommand(value) {
  const cleaned = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  if (!cleaned) return '';
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `skill-${cleaned}`;
  return prefixed.slice(0, 32).replace(/-+$/g, '');
}

function yamlScalar(value) {
  const clean = singleLine(value);
  if (!clean) return '""';
  const lower = clean.toLowerCase();
  if (
    YAML_PLAIN_SAFE_RE.test(clean)
    && !YAML_RESERVED_WORDS.has(lower)
    && !clean.includes(': ')
    && !clean.endsWith(':')
    && !clean.includes(' #')
  ) {
    return clean;
  }
  const escaped = clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

// What stands between commas or line ends; a pattern in brackets may hold commas of its own.
const TOOL_ITEM_RE = /(?:\([^()]*\)|[^\n,(]|\()+/g;

function toolItems(raw) {
  return (Array.isArray(raw) ? raw : [raw])
    .flatMap((item) => (typeof item === 'string' ? item.match(TOOL_ITEM_RE) || [] : []))
    .map(normalizeString)
    .filter(Boolean);
}

function normalizeAllowedTools(raw) {
  const seen = new Set();
  const out = [];
  for (const clean of toolItems(raw)) {
    if (!SAFE_TOOL_NAME_RE.test(clean)) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_ALLOWED_TOOLS) break;
  }
  return out;
}

function normalizeSkillDraft(draft = {}) {
  const src = draft && typeof draft === 'object' && !Array.isArray(draft) ? draft : {};
  const name = singleLine(src.name);
  const command = normalizeString(src.command).toLowerCase().replace(/^\//, '');
  const description = singleLine(src.description);
  const autoIndex = src.autoIndex === true;
  const whenToUse = autoIndex ? singleLine(src.whenToUse) : '';
  const allowedTools = normalizeAllowedTools(src.allowedTools);
  const instructions = stripControlChars(String(src.instructions ?? '').replace(/\r\n/g, '\n')).trim();
  return {
    name,
    command,
    description,
    autoIndex,
    whenToUse,
    allowedTools,
    instructions,
  };
}

// The header's lines for each field of the dialog; none where a field says nothing.
function fieldLines(clean) {
  return {
    name: [`name: ${yamlScalar(clean.name)}`],
    description: clean.description ? [`description: ${yamlScalar(clean.description)}`] : [],
    command: [`command: ${clean.command}`],
    autoindex: clean.autoIndex ? [] : ['autoIndex: false'],
    whentouse: clean.autoIndex && clean.whenToUse ? [`whenToUse: ${yamlScalar(clean.whenToUse)}`] : [],
    allowedtools: clean.allowedTools.length ? ['allowedTools:', ...clean.allowedTools.map((tool) => `  - ${yamlScalar(tool)}`)] : [],
  };
}

const sameTools = (left, right) => toolItems(left).join('\n') === toolItems(right).join('\n');

// The fields whose lines stay as the file has them: the dialog shows them as they were read.
function unchangedFields(clean, rawTools, original) {
  const meta = parseFrontmatter(original);
  return new Set([
    ['name', singleLine(meta.name) === clean.name],
    ['description', singleLine(meta.description) === clean.description],
    ['command', normalizeString(meta.command).toLowerCase() === clean.command],
    ['autoindex', (meta.autoIndex !== false) === clean.autoIndex],
    ['whentouse', !clean.autoIndex || singleLine(meta.whenToUse) === clean.whenToUse],
    ['allowedtools', sameTools(rawTools, meta.allowedTools)],
  ].filter(([, same]) => same).map(([field]) => field));
}

// A header as its top-level keys, each with the lines that belong to it.
function headerBlocks(original) {
  const blocks = [];
  for (const line of original.split('\n')) {
    const key = /^([A-Za-z0-9_-]+)\s*:/.exec(line)?.[1];
    if (key || !blocks.length) blocks.push({ field: String(key || '').toLowerCase().replace(/[-_]/g, ''), lines: [] });
    blocks[blocks.length - 1].lines.push(line);
  }
  return blocks;
}

function editedHeader(fields, unchanged, original) {
  const lines = [];
  const written = new Set();
  for (const block of headerBlocks(original)) {
    if (!(block.field in fields) || unchanged.has(block.field)) lines.push(...block.lines);
    else if (!written.has(block.field)) lines.push(...fields[block.field]);
    written.add(block.field);
  }
  for (const [field, own] of Object.entries(fields)) {
    if (!written.has(field) && !unchanged.has(field)) lines.push(...own);
  }
  return lines;
}

function serializeSkillMarkdown(draft = {}, { originalMarkdown = '' } = {}) {
  const clean = normalizeSkillDraft(draft);
  const fields = fieldLines(clean);
  const { frontmatter: original, body: oldBody } = splitFrontmatter(originalMarkdown);
  const header = original
    ? editedHeader(fields, unchangedFields(clean, draft.allowedTools, original), original)
    : Object.values(fields).flat();
  // The blank lines around the steps, and the line endings, stay as the file has them.
  const [, before, after] = oldBody.trim() ? /^((?:[^\S\n]*\n)*)[^]*?(\s*)$/.exec(oldBody) : ['', '', '\n'];
  const same = normalizeSkillDraft({ instructions: oldBody }).instructions === clean.instructions;
  const body = same ? oldBody : before + clean.instructions + after;
  const markdown = `${['---', ...header, '---', ''].join('\n')}${clean.instructions ? body : ''}`;
  return /\r\n/.test(originalMarkdown) && !/(?:^|[^\r])\n/.test(originalMarkdown) ? markdown.replace(/\n/g, '\r\n') : markdown;
}

// The first tool that cannot be written as it is, unless the file already has the same list.
function unwritableTool(raw, originalMarkdown) {
  const bad = toolItems(raw).find((tool) => !SAFE_TOOL_NAME_RE.test(tool));
  if (!bad || !originalMarkdown) return bad || '';
  return sameTools(raw, parseFrontmatter(splitFrontmatter(originalMarkdown).frontmatter).allowedTools) ? '' : bad;
}

function validateSkillDraft(
  draft = {},
  {
    existingEntries = [],
    reservedCommands = RESERVED_SKILL_COMMANDS,
    editingId = '',
    originalMarkdown = '',
  } = {},
) {
  const clean = normalizeSkillDraft(draft);
  const errors = {};
  if (!clean.name) {
    errors.name = 'Give the skill a short name.';
  } else if (clean.name.length > MAX_SKILL_NAME_CHARS) {
    errors.name = `Keep the name under ${MAX_SKILL_NAME_CHARS} characters.`;
  }

  if (!clean.command) {
    errors.command = 'Choose a slash command (for example: check-layout).';
  } else if (!SKILL_COMMAND_PATTERN.test(clean.command)) {
    errors.command = 'Start with a lowercase letter and use only lowercase letters, numbers, and hyphens (max 32).';
  } else if (reservedCommands.has(clean.command)) {
    errors.command = `/${clean.command} is a built-in Jenny command. Pick another command.`;
  } else {
    const normalizedEditingId = normalizeString(editingId);
    const conflict = (Array.isArray(existingEntries) ? existingEntries : []).find((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      if (normalizedEditingId && String(entry.id || '') === normalizedEditingId) return false;
      return String(entry.command || '').trim().toLowerCase() === clean.command;
    });
    if (conflict) {
      const scopeLabel = conflict.scope === 'bundled'
        ? 'bundled'
        : conflict.scope === 'project'
          ? 'project'
          : 'personal';
      errors.command = `/${clean.command} is already used by the ${scopeLabel} skill "${conflict.name || conflict.id}".`;
    }
  }

  if (clean.description.length > MAX_SKILL_DESCRIPTION_CHARS) {
    errors.description = `Keep the description under ${MAX_SKILL_DESCRIPTION_CHARS} characters.`;
  }
  if (clean.whenToUse.length > MAX_SKILL_WHEN_TO_USE_CHARS) {
    errors.whenToUse = `Keep "When to use" under ${MAX_SKILL_WHEN_TO_USE_CHARS} characters.`;
  }
  if (!clean.instructions) {
    errors.instructions = 'Write the steps or guidance Jenny should follow.';
  }

  const badTool = unwritableTool(draft?.allowedTools, originalMarkdown);
  if (badTool) errors.allowedTools = `"${badTool.slice(0, 80)}" is not a tool name.`;

  const markdown = serializeSkillMarkdown({ ...clean, allowedTools: draft?.allowedTools }, { originalMarkdown });
  const byteLength = Buffer.byteLength(markdown, 'utf8');
  if (byteLength > MAX_SKILL_METADATA_BYTES) {
    errors.instructions = `Skill file is ${(byteLength / 1024).toFixed(1)} KB; keep it at 15.0 KB or less.`;
  }

  const ok = Object.keys(errors).length === 0;
  return {
    ok,
    errors,
    draft: clean,
    markdown,
    byteLength,
    maxBytes: MAX_SKILL_METADATA_BYTES,
  };
}

module.exports = {
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_METADATA_BYTES,
  MAX_SKILL_NAME_CHARS,
  MAX_SKILL_WHEN_TO_USE_CHARS,
  RESERVED_SKILL_COMMANDS,
  SKILL_COMMAND_PATTERN,
  normalizeAllowedTools,
  normalizeSkillDraft,
  serializeSkillMarkdown,
  slugifySkillCommand,
  validateSkillDraft,
  yamlScalar,
};
