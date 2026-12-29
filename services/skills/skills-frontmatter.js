const { normalizeString } = require('../shared/normalize');

const TOOL_NAME_ALIASES = Object.freeze({
  bash: 'run_command',
  glob: 'glob_files',
  grep: 'grep_search',
});

class SkillParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SkillParseError';
  }
}

function normalizeAllowedToolName(value) {
  const normalized = normalizeString(value);
  if (!normalized) {
    return '';
  }
  const alias = TOOL_NAME_ALIASES[normalized.toLowerCase()];
  return alias || normalized;
}

function splitFrontmatter(content) {
  // Normalize CRLF to LF so the delimiter checks work on Windows checkouts
  // (where core.autocrlf=true converts the bundled SKILL.md files to CRLF).
  const normalized = String(content || '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { frontmatter: '', body: normalized };
  }
  const closingIndex = normalized.indexOf('\n---\n', 4);
  if (closingIndex === -1) {
    throw new SkillParseError('Skill frontmatter is missing a closing delimiter.');
  }
  return {
    frontmatter: normalized.slice(4, closingIndex),
    body: normalized.slice(closingIndex + 5),
  };
}

function unquoteYamlScalar(raw) {
  const trimmed = normalizeString(raw);
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\nrt])/g, (_, ch) => {
      if (ch === 'n') return '\n';
      if (ch === 'r') return '\r';
      if (ch === 't') return '\t';
      return ch;
    });
  }
  if (trimmed.length >= 2 && trimmed.startsWith('\'') && trimmed.endsWith('\'')) {
    return trimmed.slice(1, -1).replace(/''/g, '\'');
  }
  return trimmed;
}

function parseFrontmatter(frontmatter) {
  const result = {
    name: '',
    description: '',
    command: '',
    commandExplicit: false,
    whenToUse: '',
    allowedTools: [],
    always: false,
    autoIndex: true,
  };
  if (!normalizeString(frontmatter)) {
    return result;
  }

  let metadataDepth = -1;
  let metadataAlwaysDepth = -1;
  let metadataAlwaysSource = '';
  let hasJennyMetadata = false;
  let allowedToolsDepth = -1;
  for (const rawLine of String(frontmatter).split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, '  ');
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    const indent = line.length - line.trimStart().length;
    while (allowedToolsDepth !== -1 && indent <= allowedToolsDepth) {
      allowedToolsDepth = -1;
    }
    while (metadataAlwaysDepth !== -1 && indent <= metadataAlwaysDepth) {
      metadataAlwaysDepth = -1;
    }
    while (metadataDepth !== -1 && indent <= metadataDepth && metadataAlwaysDepth === -1) {
      metadataDepth = -1;
    }

    if (/^metadata\s*:\s*$/i.test(trimmed)) {
      metadataDepth = indent;
      metadataAlwaysDepth = -1;
      continue;
    }
    // "nanobot" is a compatibility alias for third-party skill packs.
    const metadataAlwaysMatch = trimmed.match(/^(jenny|nanobot)\s*:\s*$/i);
    if (metadataDepth !== -1 && metadataAlwaysMatch) {
      metadataAlwaysDepth = indent;
      metadataAlwaysSource = metadataAlwaysMatch[1].toLowerCase();
      hasJennyMetadata ||= metadataAlwaysSource === 'jenny';
      continue;
    }

    const keyValueMatch = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (keyValueMatch) {
      const key = normalizeString(keyValueMatch[1]).toLowerCase();
      const rawValue = unquoteYamlScalar(keyValueMatch[2]);
      if (metadataAlwaysDepth !== -1 && key === 'always') {
        if (metadataAlwaysSource === 'jenny' || !hasJennyMetadata) {
          result.always = ['1', 'true', 'yes', 'on'].includes(rawValue.toLowerCase());
        }
        continue;
      }
      if (key === 'name') {
        result.name = rawValue;
        continue;
      }
      if (key === 'description') {
        result.description = rawValue;
        continue;
      }
      if (key === 'command') {
        result.command = rawValue;
        result.commandExplicit = true;
        continue;
      }
      if (key === 'whentouse' || key === 'when_to_use' || key === 'when-to-use') {
        result.whenToUse = rawValue;
        continue;
      }
      if (key === 'autoindex' || key === 'auto_index' || key === 'auto-index') {
        const lower = rawValue.toLowerCase();
        if (['0', 'false', 'no', 'off'].includes(lower)) result.autoIndex = false;
        else if (['1', 'true', 'yes', 'on'].includes(lower)) result.autoIndex = true;
        continue;
      }
      if (
        key === 'allowedtools'
        || key === 'allowed_tools'
        || key === 'allowed-tools'
      ) {
        if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
          result.allowedTools = rawValue
            .slice(1, -1)
            .split(',')
            .map((entry) => normalizeString(entry).replace(/^['"]|['"]$/g, ''))
            .filter(Boolean);
        } else if (rawValue) {
          result.allowedTools = [rawValue];
        } else {
          result.allowedTools = [];
          allowedToolsDepth = indent;
        }
        continue;
      }
    }

    if (
      (trimmed.startsWith('- ') || trimmed.startsWith('* '))
      && allowedToolsDepth !== -1
      && metadataAlwaysDepth === -1
      && metadataDepth === -1
      && Array.isArray(result.allowedTools)
    ) {
      const tool = normalizeString(trimmed.slice(2)).replace(/^['"]|['"]$/g, '');
      if (tool) {
        result.allowedTools.push(tool);
      }
    }
  }

  result.allowedTools = Array.from(
    new Set(
      result.allowedTools
        .map((toolName) => normalizeAllowedToolName(toolName))
        .filter(Boolean)
    )
  );
  return result;
}

module.exports = {
  SkillParseError,
  parseFrontmatter,
  splitFrontmatter,
};
