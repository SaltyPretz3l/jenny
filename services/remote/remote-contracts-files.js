'use strict';

// The closed params schemas of a project's files, Git, the terminal, what Jenny made and undoing her edits (row 277,
// Wave 4), with the reading commands of row 229. Joined in remote-contracts.js; who may send each one is declared in
// remote-authority.js, and what a path may name is decided by remote-files-place.js.
const { REMOTE_LIMITS } = require('./remote-limits');
const { ID, ASSET_ID, ON, text, closed, all } = require('./remote-contract-parts');

const PROJECT = Object.freeze({ type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' });
// Inside the chat's or the project's own folder; '' is the folder itself where a folder may be named.
const PATH = Object.freeze({ type: 'string', minLength: 1, maxLength: REMOTE_LIMITS.FILE_PATH_MAX });
const PATHS = Object.freeze({ type: 'array', items: PATH, minItems: 1, maxItems: 500, uniqueItems: true });
const VERSION = Object.freeze({ type: 'string', pattern: '^vf2_[A-Za-z0-9_-]{43}$' });
const HASH = Object.freeze({ type: 'string', pattern: '^[0-9a-f]{40,64}$' });
const BRANCH = Object.freeze({ type: 'string', minLength: 1, maxLength: 250, pattern: '^(?!-)[^\\u0000-\\u0020]+$' });
const ADDRESS = Object.freeze({ type: 'string', minLength: 1, maxLength: 2048, pattern: '^[^\\u0000-\\u001f]+$' });
const TERMINAL = Object.freeze({ type: 'string', pattern: '^rterm_[a-f0-9]{24}$' });
const ARTIFACT = Object.freeze({ type: 'string', pattern: '^[A-Za-z0-9_-]{1,512}$' });
const CHANGE_SET = Object.freeze({ type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' });
const COLS = Object.freeze({ type: 'integer', minimum: 20, maximum: 400 });
const ROWS = Object.freeze({ type: 'integer', minimum: 5, maximum: 200 });

// One chat or one project, never both and never neither.
function inFolder(properties = {}, required = []) {
  return {
    oneOf: [
      closed({ session_id: ID, ...properties }, ['session_id', ...required]),
      closed({ project_id: PROJECT, ...properties }, ['project_id', ...required]),
    ],
  };
}

const FILE_OPERATION_SCHEMAS = Object.freeze({
  'files.list': inFolder({ path: { ...PATH, minLength: 0 } }),
  'files.find': inFolder({ query: text(REMOTE_LIMITS.SEARCH_QUERY_MAX) }, ['query']),
  'files.read': inFolder({ path: PATH }, ['path']),
  'files.changes': all({ session_id: ID }),
  'files.change': all({ session_id: ID, path: PATH }),
  'files.search': inFolder({ query: text(REMOTE_LIMITS.SEARCH_QUERY_MAX, REMOTE_LIMITS.SEARCH_QUERY_MIN), match_case: ON, whole_word: ON }, ['query']),
  'files.open': inFolder({ path: PATH }, ['path']),
  'files.save': inFolder({ path: PATH, version: VERSION, text: text(REMOTE_LIMITS.FILE_EDIT_MAX_BYTES, 0) }, ['path', 'version', 'text']),
  'files.create': inFolder({ path: PATH, kind: { type: 'string', enum: ['file', 'folder'] } }, ['path', 'kind']),
  'files.move': inFolder({ from: PATH, to: PATH }, ['from', 'to']),
  'files.trash': inFolder({ path: PATH }, ['path']),
  'files.get': inFolder({ path: PATH }, ['path']),
  'files.put': inFolder({ path: PATH, asset_id: ASSET_ID }, ['path', 'asset_id']),

  'artifacts.list': all({ session_id: ID }),
  'artifacts.open': closed({ session_id: ID, artifact_id: ARTIFACT, as_file: ON }, ['session_id', 'artifact_id']),

  'edits.list': all({ session_id: ID }),
  'edits.preview': all({ session_id: ID, change_set_id: CHANGE_SET }),
  'edits.undo': closed({ session_id: ID, change_set_id: CHANGE_SET, skip_changed: ON }, ['session_id', 'change_set_id']),

  'git.status': inFolder(),
  'git.diff': inFolder({ path: PATH }, ['path']),
  'git.log': inFolder(),
  // Without a path the files of the commit, with one that file's change.
  'git.commit_view': inFolder({ hash: HASH, path: PATH }, ['hash']),
  'git.branches': inFolder(),
  'git.stage': inFolder({ paths: PATHS }, ['paths']),
  'git.unstage': inFolder({ paths: PATHS }, ['paths']),
  'git.discard': inFolder({ paths: PATHS }, ['paths']),
  'git.commit': inFolder({ message: text(10_000) }, ['message']),
  'git.switch': inFolder({ branch: BRANCH, create: ON }, ['branch']),
  'git.fetch': inFolder(),
  'git.pull': inFolder({ branch: BRANCH }, ['branch']),
  // `remote` is the first push of a branch, to the place the owner chose. `confirmed_address` is the one the phone
  // showed after a refusal that named it.
  'git.push': inFolder({ branch: BRANCH, remote: BRANCH, confirmed_address: ADDRESS }, ['branch']),
  'git.stop': inFolder(),

  'terminal.open': inFolder({ cols: COLS, rows: ROWS }, ['cols', 'rows']),
  'terminal.read': all({ terminal_id: TERMINAL, after: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }),
  'terminal.write': all({ terminal_id: TERMINAL, data: text(REMOTE_LIMITS.TERMINAL_WRITE_MAX) }),
  'terminal.resize': all({ terminal_id: TERMINAL, cols: COLS, rows: ROWS }),
  'terminal.close': all({ terminal_id: TERMINAL }),
});

const FILE_BYTE_BOUNDS = Object.freeze({
  'files.save': [['text', REMOTE_LIMITS.FILE_EDIT_MAX_BYTES]],
  'terminal.write': [['data', REMOTE_LIMITS.TERMINAL_WRITE_MAX]],
});

module.exports = { FILE_OPERATION_SCHEMAS, FILE_BYTE_BOUNDS };
