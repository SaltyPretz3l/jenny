'use strict';

// Row 224 slice B6 (the workspace IDE toolchains plan, section 6):
// `list_build_targets` lists what the project's own files say can be built, run or tested,
// with the command each one runs. It is read-only and starts nothing: the model runs a
// target through `run_command` and that tool's own approval. Discovery comes from the
// project-bound targets service in the execution context (never from an argument), and
// everything it returns is bounded: project files are untrusted, so only the fields below
// reach the model, a target's `env` is reduced to variable names, and `${env:NAME}`
// references stay as written.

const {
  invalidArguments,
  manifestSchema,
  plural,
  readStringArgument,
  serviceUnavailable,
  summaryArgument,
  toolFailure,
} = require('./tool-result');
const { TOOL_ERROR_CODES } = require('../../backend/error-codes');
const { TARGET_KINDS: KINDS } = require('../../workspace-targets');

const RESULT_KIND = 'list_build_targets';
const LABEL = 'List build targets';
const MAX_QUERY_CHARS = 100;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_SKIPPED = 20;
const MAX_RESULT_BYTES = 48 * 1024;
// Room kept for the counts, which are written after the targets that fit are known.
const COUNT_HEADROOM_BYTES = 64;

const SAFE_ARGUMENT_RE = /^[A-Za-z0-9_@+=:,./-]+$/;
const KNOWN_VARIABLE_RE = /\$\{(?:workspaceFolder|file|fileBasenameNoExtension|env:[A-Za-z_][A-Za-z0-9_]*)\}/g;
const FILE_VARIABLE_RE = /\$\{(?:file|fileBasenameNoExtension)\}/;
const WORKSPACE_VARIABLE = '${workspaceFolder}';
// Characters a double-quoted word cannot carry the same way in every shell: the quote
// itself, the backtick, a backslash (bash reads it as an escape; cmd and PowerShell do
// not), `%` (cmd expands it inside quotes) and control characters.
// eslint-disable-next-line no-control-regex
const UNQUOTABLE_RE = /["`\\%\u0000-\u001f\u007f-\u009f]/;

// A target at the project root can refer to the root as `.`; a deeper one keeps the token.
function fillRoot(text, cwd) {
  return cwd === '.' ? text.replaceAll(WORKSPACE_VARIABLE, '.') : text;
}

// The one string for run_command, or null when an argument cannot be written safely.
function commandLineOf(target) {
  if (target.command !== undefined) return fillRoot(target.command, target.cwd);
  const parts = [];
  for (const raw of target.argv) {
    const argument = fillRoot(raw, target.cwd);
    if (SAFE_ARGUMENT_RE.test(argument)) {
      parts.push(argument);
    } else if (UNQUOTABLE_RE.test(argument) || argument.replace(KNOWN_VARIABLE_RE, '').includes('$')) {
      return null;
    } else {
      parts.push(`"${argument}"`);
    }
  }
  return parts.join(' ');
}

function present(target) {
  const commandLine = commandLineOf(target);
  const text = commandLine ?? target.argv.join(' ');
  const item = {
    id: target.id, label: target.label, kind: target.kind, source: target.source, file: target.file,
    cwd: target.cwd, command_line: commandLine,
    needs_file: FILE_VARIABLE_RE.test(text),
  };
  if (commandLine === null) item.argv = [...target.argv];
  if (target.env) item.env_names = Object.keys(target.env);
  if (Array.isArray(target.dependsOn) && target.dependsOn.length) item.depends_on = [...target.dependsOn];
  return item;
}

function readFilters(input) {
  const raw = input && typeof input === 'object' ? input : {};
  let kind = '';
  if (raw.kind !== undefined && raw.kind !== null && raw.kind !== '') {
    if (!KINDS.includes(raw.kind)) return { error: `kind must be one of ${KINDS.join(', ')}.` };
    kind = raw.kind;
  }
  const query = readStringArgument(raw, 'query', { maxLength: MAX_QUERY_CHARS });
  if (query.error) return { error: query.error };
  let limit = DEFAULT_LIMIT;
  if (raw.limit !== undefined && raw.limit !== null) {
    if (!Number.isInteger(raw.limit) || raw.limit < 1 || raw.limit > MAX_LIMIT) {
      return { error: `limit must be a whole number from 1 to ${MAX_LIMIT}.` };
    }
    limit = raw.limit;
  }
  return { kind, query: query.value.toLowerCase(), limit };
}

function skippedOf(sources) {
  return (Array.isArray(sources) ? sources : [])
    .filter((entry) => entry.status !== 'ok')
    .slice(0, MAX_SKIPPED)
    .map((entry) => {
      const item = { source: entry.source, file: entry.file, reason: entry.reason || entry.status };
      if (entry.name) item.name = entry.name;
      return item;
    });
}

function noteOf(shown) {
  const parts = ['Run a target with run_command: pass command_line as the command and cwd as its cwd.'];
  if (shown.some((item) => item.command_line === null)) {
    parts.push('A target with a null command_line has only argv: it cannot be written as one safe line, so ask the user before running it.');
  }
  if (shown.some((item) => item.needs_file)) {
    parts.push('A target with needs_file true needs ${file} or ${fileBasenameNoExtension} replaced by the file you mean.');
  }
  if (shown.some((item) => typeof item.command_line === 'string' && item.command_line.includes(WORKSPACE_VARIABLE))) {
    parts.push('A command_line that still has ${workspaceFolder} needs it replaced by the project root, because the target runs in a folder below it.');
  }
  if (shown.some((item) => typeof item.command_line === 'string' && item.command_line.includes('${env:'))) {
    parts.push('${env:NAME} stands for environment variable NAME: write it the way the shell you run in reads a variable.');
  }
  return parts.join(' ');
}

// Keeps the first `limit` targets that fit under the size bound, in discovery order.
function fitTargets(items, limit, fixedBytes) {
  const kept = [];
  let bytes = fixedBytes + COUNT_HEADROOM_BYTES;
  for (const item of items.slice(0, limit)) {
    const size = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
    if (bytes + size > MAX_RESULT_BYTES) break;
    bytes += size;
    kept.push(item);
  }
  return kept;
}

function summaryOf(shown, total) {
  const counts = KINDS.map((kind) => [kind, shown.filter((item) => item.kind === kind).length]).filter(([, count]) => count > 0);
  const head = plural(shown.length, 'target');
  const detail = counts.length ? `: ${counts.map(([kind, count]) => `${count} ${kind}`).join(', ')}` : '';
  const more = total > shown.length ? ` (${total - shown.length} more omitted)` : '';
  return `${head}${detail}${more}`;
}

// A failure the plain way: a switched-off or missing helper is DISABLED, anything else names its code.
function discoveryFailure(code) {
  const name = typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? code : 'discover_failed';
  if (name === 'disabled') {
    return serviceUnavailable(RESULT_KIND, {
      label: LABEL,
      content: 'Build target discovery is turned off (the project environment feature is disabled).',
      metadata: { code: name },
    });
  }
  if (name === 'helper_unavailable') {
    return serviceUnavailable(RESULT_KIND, {
      label: LABEL,
      content: 'Build target discovery is not available: the toolchain helper is missing (helper_unavailable).',
      metadata: { code: name },
    });
  }
  return toolFailure(RESULT_KIND, {
    content: `Build target discovery failed (${name}).`,
    summary: `${LABEL} failed`,
    reason: name,
    errorCode: TOOL_ERROR_CODES.EXECUTION_FAILED,
    metadata: { code: name },
  });
}

module.exports = {
  name: 'list_build_targets',
  ...manifestSchema('list_build_targets'),
  category: 'builtin',
  readOnly: true,
  workspaceRequired: true,

  summarize(input) {
    const kind = summaryArgument(input, 'kind', 20);
    const query = summaryArgument(input, 'query', MAX_QUERY_CHARS);
    return `List build targets${kind ? ` (${kind})` : ''}${query ? ` matching ${query}` : ''}`;
  },

  async execute(input, context) {
    const filters = readFilters(input);
    if (filters.error) return invalidArguments(RESULT_KIND, { label: LABEL, content: filters.error });
    const service = context?.workspaceTargetsService;
    if (!service || typeof service.discover !== 'function') {
      return serviceUnavailable(RESULT_KIND, {
        label: LABEL,
        content: 'Build target discovery is not available for this project.',
      });
    }
    let found;
    try {
      found = await service.discover();
    } catch (_error) {
      return discoveryFailure('discover_failed');
    }
    if (!found?.ok) return discoveryFailure(found?.code);

    const matching = found.targets
      .filter((target) => !filters.kind || target.kind === filters.kind)
      .filter((target) => !filters.query
        || target.id.toLowerCase().includes(filters.query) || target.label.toLowerCase().includes(filters.query))
      .map(present);
    const skipped = skippedOf(found.sources);
    const fixedBytes = Buffer.byteLength(JSON.stringify({
      total: 0, omitted_count: 0, truncated: false, skipped, note: noteOf(matching),
    }), 'utf8');
    const shown = fitTargets(matching, filters.limit, fixedBytes);
    const omitted = matching.length - shown.length;
    const body = {
      targets: shown,
      total: matching.length,
      omitted_count: omitted,
      truncated: found.truncated === true || omitted > 0,
      skipped,
      note: noteOf(shown),
    };
    return {
      content: JSON.stringify(body),
      summary: summaryOf(shown, matching.length),
      isError: false,
      metadata: {
        result_kind: RESULT_KIND,
        count: shown.length,
        total: matching.length,
        omitted_count: omitted,
        truncated: body.truncated,
      },
    };
  },
};
