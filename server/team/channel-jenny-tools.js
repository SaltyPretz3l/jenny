'use strict';

// The tools an @Jenny channel reply may use (row 223 Phase 3, decision C8). The set is closed by construction: this
// module defines read-only tools only, so no write, edit, command, terminal, Git, plugin or MCP tool can be offered or
// run from a channel, whatever the model asks for. A call to any other name answers a refusal the model reads.
//
// - Every channel: `jenny_help`, which searches and reads only the guide bundled with Jenny (app-guide-service.js).
// - A project channel (`chan_project_*`, `chan_psub_*`) of a project whose folder exists, on a host with project file
//   tools on: also `read_file`, `list_dir`, `glob_files` and `grep_search`. They run through the project files'
//   reader view (project-files.js `team.project.files.list` / `team.project.files.read`) as the asking member's own
//   device, so the one authorization function, the project gate, the sensitive-name filter and the folder's
//   containment (links and junctions included) decide every read exactly as they do for that member's Files panel.
//   `#team`, custom channels and direct conversations never get them.
//
// Bounds: one result is at most LIMITS.JENNY_TOOL_RESULT_MAX_BYTES of UTF-8; a listing walks at most LIST_PAGES pages;
// a search reads at most SEARCH_FILES files and SEARCH_BYTES of text, matches plain text only (never a regular
// expression a model wrote) and answers at most SEARCH_MATCHES lines. One reply (one tools instance) lists each folder
// once and reads at most REPLY_READS files in all, whatever the model asks for. File text and paths go to the model
// only: no log line or event carries them.

const { cutUtf8 } = require('./channel-jenny-context');
const { LIMITS } = require('./collab-contract');

const LIST_PAGES = 10;
const LIST_CHILDREN_MAX = 300;
const GLOB_MATCHES_MAX = 200;
const SEARCH_FILES = 200;
const SEARCH_BYTES = 4 * 1024 * 1024;
const SEARCH_MATCHES = 50;
const LINE_CLIP = 200;
const READ_LINES_DEFAULT = 400;
const READ_LINES_MAX = 2000;
const QUERY_MAX = 200;
const REPLY_READS = 400;
const FILE_TOOLS = Object.freeze(['read_file', 'list_dir', 'glob_files', 'grep_search']);

const fn = (name, description, properties, required = []) => ({
  type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});
const DEFINITIONS = Object.freeze({
  jenny_help: fn('jenny_help', 'Search or read the guide bundled with Jenny (how teams, channels, roles, GPUs and project files work).', {
    action: { type: 'string', enum: ['search', 'read'] }, query: { type: 'string' }, page: { type: 'string' },
  }, ['action']),
  read_file: fn('read_file', 'Read a text file of this project. Paths are relative to the project folder.', {
    path: { type: 'string' }, start_line: { type: 'integer', minimum: 1 }, max_lines: { type: 'integer', minimum: 1, maximum: READ_LINES_MAX },
  }, ['path']),
  list_dir: fn('list_dir', "List one folder of this project (the project's top folder when path is empty).", {
    path: { type: 'string' },
  }),
  glob_files: fn('glob_files', 'Find project files whose path matches a glob such as src/**/*.js or *.md.', {
    pattern: { type: 'string' },
  }, ['pattern']),
  grep_search: fn('grep_search', 'Search the text of project files for plain words (not a regular expression), optionally under one folder.', {
    query: { type: 'string' }, path: { type: 'string' },
  }, ['query']),
});

// Cuts `text` to the result bound in UTF-8 bytes, on a character boundary, and says so.
function bounded(text) {
  const max = LIMITS.JENNY_TOOL_RESULT_MAX_BYTES;
  return cutUtf8(String(text), max, `\n[cut: the result was longer than ${max} bytes]`);
}

// A model-written path as the reader view takes it: forward slashes, no leading `./` or `/`; '' for the top folder.
function cleanPath(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\\/gu, '/').replace(/^(?:\/|\.\/)+/u, '').replace(/\/+$/u, '');
}

// A glob as tokens: `**/` (no folder or any folders), `**` (anything), `*` (anything within one name), `?` (one
// character within a name), else one literal character. `test` walks the tokens backwards keeping one row of booleans,
// so a match costs tokens x path length whatever the pattern: no regular expression, nothing to backtrack.
function globTokens(pattern) {
  const chars = Array.from(pattern);
  const tokens = [];
  for (let at = 0; at < chars.length; at += 1) {
    if (chars[at] === '*' && chars[at + 1] === '*') {
      const slash = chars[at + 2] === '/';
      at += slash ? 2 : 1;
      if (!slash) while (chars[at + 1] === '*') at += 1; // `***` is `**`
      tokens.push(slash ? '**/' : '**');
    } else tokens.push(chars[at] === '*' || chars[at] === '?' ? chars[at] : { literal: chars[at] });
  }
  return tokens;
}
function globExpression(pattern) {
  const tokens = globTokens(pattern);
  return {
    test(path) {
      const text = Array.from(path);
      const n = text.length;
      let next = new Uint8Array(n + 1); // does the rest of the pattern match text from j? (an empty rest: only at n)
      next[n] = 1;
      for (let i = tokens.length - 1; i >= 0; i -= 1) {
        const token = tokens[i];
        const row = new Uint8Array(n + 1);
        let slashAhead = 0; // `**/`: a '/' at or after j that the rest matches straight after
        for (let j = n; j >= 0; j -= 1) {
          const ch = j < n ? text[j] : null;
          if (token === '**/') {
            if (ch === '/' && next[j + 1]) slashAhead = 1;
            row[j] = next[j] || slashAhead;
          } else if (token === '**') row[j] = next[j] || (ch !== null && row[j + 1]);
          else if (token === '*') row[j] = next[j] || (ch !== null && ch !== '/' && row[j + 1]);
          else if (token === '?') row[j] = ch !== null && ch !== '/' && next[j + 1];
          else row[j] = ch === token.literal && next[j + 1];
        }
        next = row;
      }
      return next[0] === 1;
    },
  };
}

const refusal = (reason) => `Not available: ${reason}`;
// Said after an answer drawn from a listing that stopped at its page cap, so the model does not take it as complete.
const cutNote = (listed) => (listed.more ? '\n[listing cut: the project has more files than one reply can list]' : '');
const reasonOf = (answer) => String(answer?.error?.reason || 'unavailable');

/**
 * files: { list(params), read(params) } — the reader view's two operations already bound to the asking device
 * (channel-jenny.js builds it, and only when this reply may read project files: a project channel whose project has a
 * folder, on a host with project file tools on). guide: the app guide service (search, read). fileTools: false keeps
 * the file tools off even with a port.
 * Answers { definitions, execute(name, argumentsJson) -> Promise<string>, offered }.
 */
function createChannelTools({ files = null, guide = null, projectId = null, fileTools = true } = {}) {
  const withFiles = fileTools === true && files !== null && typeof projectId === 'string' && projectId;
  const offered = Object.freeze(['jenny_help', ...(withFiles ? FILE_TOOLS : [])]);
  const definitions = offered.map((name) => DEFINITIONS[name]);

  const listings = new Map(); // folder -> its listing, for this reply
  let reads = 0;
  let usedFiles = false; // a file tool ran for this reply (the reply line says so)
  // One file read against the reply's budget; null once the budget is used up.
  async function readOne(path) {
    if (reads >= REPLY_READS) return null;
    reads += 1;
    return files.read({ project_id: projectId, path });
  }

  async function listAll(dir = '') {
    if (!listings.has(dir)) listings.set(dir, listFolder(dir));
    return listings.get(dir);
  }
  async function listFolder(dir) {
    const rows = [];
    let cursor = 0;
    for (let page = 0; page < LIST_PAGES && cursor !== null; page += 1) {
      const answer = await files.list({ project_id: projectId, ...(dir ? { dir } : {}), cursor });
      if (answer?.ok !== true) return { failure: reasonOf(answer) };
      rows.push(...answer.entries);
      cursor = answer.next_cursor;
    }
    return { rows, more: cursor !== null };
  }

  const TOOLS = {
    jenny_help: async (args) => {
      if (!guide) return refusal('the guide is not bundled with this host');
      const action = args.action;
      if (action === 'search' && typeof args.query === 'string' && args.query.trim()) {
        return JSON.stringify(guide.search(args.query.trim().slice(0, QUERY_MAX)));
      }
      if (action === 'read' && typeof args.page === 'string' && args.page.trim()) return JSON.stringify(guide.read(args.page.trim().slice(0, 64)));
      return 'jenny_help needs action "search" with a query, or action "read" with a page.';
    },
    read_file: async (args) => {
      const path = cleanPath(args.path);
      if (!path) return 'read_file needs a file path.';
      const answer = await readOne(path);
      if (answer === null) return refusal('this reply has read as many files as it may');
      if (answer?.ok !== true) return `Could not read ${path}: ${reasonOf(answer)}`;
      if (answer.image || answer.too_large) return `${path} is a picture; channel replies cannot look at pictures.`;
      if (answer.binary) return `${path} is a binary file.`;
      const lines = String(answer.text).split('\n');
      const start = Number.isSafeInteger(args.start_line) && args.start_line > 0 ? args.start_line : 1;
      const count = Number.isSafeInteger(args.max_lines) && args.max_lines > 0 ? Math.min(args.max_lines, READ_LINES_MAX) : READ_LINES_DEFAULT;
      const shown = lines.slice(start - 1, start - 1 + count).map((line, at) => `${start + at}: ${line}`);
      const tail = start - 1 + count < lines.length || answer.truncated ? `\n[more: ${lines.length} lines read${answer.truncated ? ' of a longer file' : ''}]` : '';
      return `${path} (${answer.size} bytes)\n${shown.join('\n')}${tail}`;
    },
    list_dir: async (args) => {
      const dir = cleanPath(args.path);
      const listed = await listAll(dir);
      if (listed.failure) return `Could not list ${dir || 'the project folder'}: ${listed.failure}`;
      const depth = dir ? dir.split('/').length + 1 : 1;
      const children = listed.rows.filter((row) => row.path.split('/').length === depth).slice(0, LIST_CHILDREN_MAX);
      if (!children.length) return `${dir || 'The project folder'} is empty.${cutNote(listed)}`;
      return children.map((row) => (row.kind === 'dir' ? `${row.path}/` : `${row.path} (${row.size} bytes)`)).join('\n') + cutNote(listed);
    },
    glob_files: async (args) => {
      const pattern = typeof args.pattern === 'string' ? cleanPath(args.pattern).slice(0, QUERY_MAX) : '';
      if (!pattern) return 'glob_files needs a pattern.';
      const listed = await listAll();
      if (listed.failure) return `Could not list the project: ${listed.failure}`;
      const expression = globExpression(pattern);
      const byName = !pattern.includes('/');
      const found = listed.rows.filter((row) => row.kind === 'file'
        && (expression.test(row.path) || (byName && expression.test(row.path.slice(row.path.lastIndexOf('/') + 1)))));
      if (!found.length) return `No file matches ${pattern}.${cutNote(listed)}`;
      const shown = found.slice(0, GLOB_MATCHES_MAX).map((row) => row.path);
      return `${shown.join('\n')}${found.length > shown.length ? `\n[${found.length - shown.length} more]` : ''}${cutNote(listed)}`;
    },
    grep_search: async (args) => {
      const query = typeof args.query === 'string' ? args.query.trim().slice(0, QUERY_MAX) : '';
      if (!query) return 'grep_search needs words to search for.';
      const dir = cleanPath(args.path);
      const listed = await listAll(dir);
      if (listed.failure) return `Could not list ${dir || 'the project'}: ${listed.failure}`;
      const needle = query.toLowerCase();
      const matches = [];
      let read = 0;
      let bytes = 0;
      for (const row of listed.rows) {
        if (row.kind !== 'file' || matches.length >= SEARCH_MATCHES || read >= SEARCH_FILES || bytes >= SEARCH_BYTES) continue;
        read += 1;
        const answer = await readOne(row.path);
        if (answer === null) break;
        if (answer?.ok !== true || answer.binary || typeof answer.text !== 'string') continue;
        bytes += answer.text.length;
        answer.text.split('\n').forEach((line, at) => {
          if (matches.length < SEARCH_MATCHES && line.toLowerCase().includes(needle)) {
            matches.push(`${row.path}:${at + 1}: ${line.trim().slice(0, LINE_CLIP)}`);
          }
        });
      }
      if (!matches.length) return `No match for "${query}"${read >= SEARCH_FILES || bytes >= SEARCH_BYTES ? ' in the files searched' : ''}.${cutNote(listed)}`;
      return matches.join('\n') + cutNote(listed);
    },
  };

  async function execute(name, argumentsJson) {
    if (!offered.includes(name)) return refusal(`${name || 'that tool'} is not offered in this channel. Channel replies can only read.`);
    let args;
    try { args = argumentsJson ? JSON.parse(argumentsJson) : {}; } catch { return `The arguments for ${name} were not valid JSON.`; }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return `The arguments for ${name} must be an object.`;
    try {
      const result = bounded(await TOOLS[name](args));
      if (FILE_TOOLS.includes(name)) usedFiles = true;
      return result;
    } catch {
      return refusal(`${name} failed`);
    }
  }

  return Object.freeze({ definitions, execute, offered, usedFiles: () => usedFiles });
}

module.exports = { FILE_TOOLS, createChannelTools, globExpression };
