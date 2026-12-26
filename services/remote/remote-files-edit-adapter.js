'use strict';

// Changing project files from a phone with Full control (row 277, G18): searching inside them, editing one, making,
// renaming, moving and deleting, and carrying a file to or from the phone. Each command names a chat or a project and
// goes through the boundary in remote-files-place.js; the writing is done by the services the desktop's own editor
// uses, on the folder's captured authority.
//
// - A save says which version of the file the phone read; one that changed since is refused, never merged.
// - Nothing is ever written over: making, moving and uploading need a free name.
// - Deleting is the recycle bin or nothing.
// - The bytes of a file travel through the upload store (remote-assets.js), so no address ever names a path.
const { remoteError } = require('./remote-errors');
const { REMOTE_LIMITS } = require('./remote-limits');
const {
  cleanPath, isPrivatePath, noFile, privateFile,
} = require('./remote-files-place');
const { createScopedRootContext } = require('../projects/project-workspace-services');
const { WORKSPACE_FS_ERROR_CODES: CODES } = require('../workspace-ide-errors');
const { normalizeWorkspaceRelPath } = require('../workspace-ide-path-guard');
const { stateOfCapture } = require('../workspace-recovery-safety-copies');
const { imageMimeOf, PROJECT_FILE_SCOPE } = require('./remote-assets');

const PREVIEW_MAX = 240;
const REFUSALS = new Map([
  [CODES.EXISTS, ['invalid_request', 'name_taken']],
  [CODES.WRITE_CONFLICT, ['stale_approval', 'file_changed']],
  [CODES.STALE_GENERATION, ['stale_approval', 'file_changed']],
  [CODES.TOO_LARGE, ['payload_too_large', 'file_too_big']],
  [CODES.TRASH_FAILED, ['not_reachable', 'recycle_bin']],
]);
const NOT_TEXT = new Set([CODES.UNSUPPORTED_ENCODING, CODES.BINARY]);

// How a file ends its lines: 'lf', 'crlf', or 'mixed', which a phone's editor would change on every line.
function lineEndsOf(content) {
  const breaks = content.match(/\r\n|\r|\n/g) || [];
  if (!breaks.length || breaks.every((mark) => mark === '\n')) return 'lf';
  return breaks.every((mark) => mark === '\r\n') ? 'crlf' : 'mixed';
}

function kindOf(name, bytes) {
  const image = imageMimeOf(bytes);
  if (image) return { kind: 'image', mime: image };
  if (/\.svg$/i.test(name)) return { kind: 'image', mime: 'image/svg+xml' };
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return { kind: 'pdf', mime: 'application/pdf' };
  return { kind: 'other', mime: 'application/octet-stream' };
}

function createRemoteFilesEditAdapter({
  backendService,
  files,
  assets,
  onChanged = () => {},
} = {}) {
  if (!backendService || !files || !assets) throw new TypeError('the file edit adapter needs the backend, the files and the assets');
  const { place } = files;
  let searching = false; // one at a time: a search reads the whole folder

  const rootOf = (folder) => createScopedRootContext(backendService.projectAuthority, folder.authority);

  function explorer(folder) {
    const root = rootOf(folder);
    return new (require('../workspace-ide-service').WorkspaceIdeService)({
      configService: { getToolsWorkspaceRoot: () => folder.root },
      rootContextProvider: () => root,
      trashItemImpl: typeof backendService.discardFile === 'function' ? (target) => backendService.discardFile(target) : null,
    });
  }

  const editor = (folder) => new (require('../versioned-workspace-file-service').VersionedWorkspaceFileService)({
    rootContext: rootOf(folder), maxReadBytes: REMOTE_LIMITS.FILE_EDIT_MAX_BYTES, maxWriteBytes: REMOTE_LIMITS.FILE_EDIT_MAX_BYTES * 2,
  });

  // The desktop's refusal as the phone's words. The rest is mapped by the boundary.
  async function told(run) {
    try {
      return await run();
    } catch (err) {
      const refusal = REFUSALS.get(err?.code);
      throw refusal ? remoteError(...refusal) : err;
    }
  }

  const within = (handler) => files.within((folder, params, context) => told(() => handler(folder, params, context)));

  // A new name: the asked path and where it really lies are allowed, it is free, and Windows can open it again.
  async function freePlace(folder, value, options) {
    const found = await place(folder, value, options);
    try { normalizeWorkspaceRelPath(found.relPath, { strictName: true }); } catch { throw remoteError('invalid_request', 'bad_name'); }
    if (found.exists) throw remoteError('invalid_request', 'name_taken');
    return found.relPath;
  }

  // Something that is there. A real folder is held to the folder names, and so is everything in it to its own.
  async function takenPlace(folder, value) {
    const found = await place(folder, value, { directory: true });
    if (!found.exists) throw noFile();
    const directory = (await explorer(folder).stat({ path: found.relPath })).kind === 'directory';
    if (directory) await files.requireOpenTree(folder, found.relPath);
    else await place(folder, value);
    return { relPath: found.relPath, directory };
  }

  async function find(folder, params) {
    if (!params.query.trim()) throw remoteError('invalid_request', 'bad_params');
    if (searching) throw remoteError('rate_limited', 'search_busy');
    searching = true;
    let answer;
    try {
      answer = await explorer(folder).searchInFiles({
        query: params.query, caseSensitive: params.match_case === true, wholeWord: params.whole_word === true,
        maxResults: REMOTE_LIMITS.FILE_SEARCH_MAX, maxDurationMs: REMOTE_LIMITS.FILE_SEARCH_BUDGET_MS,
        // Never read, so a private file neither fills the result bound nor shows that it matched (JB-517).
        skip: isPrivatePath,
      });
    } finally { searching = false; }
    const hits = answer.results.filter((row) => !isPrivatePath(row.path)).map((row) => ({
      path: row.path, line: row.line, text: row.preview.text.slice(0, PREVIEW_MAX), at: row.preview.matchStart, end: row.preview.matchEnd,
    }));
    return { hits, truncated: answer.truncated === true };
  }

  async function readForEdit(folder, relPath) {
    const file = await editor(folder).readText({ path: relPath, intent: 'edit' });
    // The path it was really read from: a folder may have become a link since it was looked at.
    if (isPrivatePath(file.path)) throw privateFile();
    return { file, ends: lineEndsOf(file.content) };
  }

  async function open(folder, params) {
    const { relPath, realPath } = await place(folder, params.path);
    let read;
    try {
      read = await readForEdit(folder, realPath);
    } catch (err) {
      if (NOT_TEXT.has(err?.code)) return { path: relPath, kind: 'other' };
      throw err;
    }
    if (read.file.editable !== true) return { path: relPath, kind: 'other' };
    if (read.ends === 'mixed') return { path: relPath, kind: 'mixed_line_ends' };
    return { path: relPath, kind: 'text', text: read.file.content.replace(/\r\n/g, '\n'), version: read.file.fileVersion };
  }

  // A phone's text has plain line ends; the file keeps the ones it has.
  async function save(folder, params) {
    const { realPath } = await place(folder, params.path);
    const { file, ends } = await readForEdit(folder, realPath);
    if (file.fileVersion !== params.version || ends === 'mixed') throw remoteError('stale_approval', 'file_changed');
    const text = params.text.replace(/\r\n?/g, '\n');
    const saved = await editor(folder).writeText({
      path: realPath, content: ends === 'crlf' ? text.replace(/\n/g, '\r\n') : text,
      expectedGeneration: file.generation, expectedFileVersion: file.fileVersion,
    });
    return { version: saved.fileVersion };
  }

  async function create(folder, params) {
    const directory = params.kind === 'folder';
    const relPath = await freePlace(folder, params.path, { directory });
    const service = explorer(folder);
    await (directory ? service.createDirectory({ path: relPath }) : service.createFile({ path: relPath }));
    onChanged();
    return { path: relPath };
  }

  async function move(folder, params) {
    const { relPath: from, directory } = await takenPlace(folder, params.from);
    const wanted = cleanPath(params.to);
    if (wanted.toLowerCase().startsWith(`${from}/`.toLowerCase())) throw remoteError('invalid_request', 'into_itself');
    // A name that is taken by the file itself: only the case of its letters changes.
    const recased = wanted !== from && wanted.toLowerCase() === from.toLowerCase();
    const to = recased ? (await place(folder, wanted, { directory })).relPath : await freePlace(folder, wanted, { directory });
    await explorer(folder).rename({ from, to });
    onChanged();
    return { path: to };
  }

  async function trash(folder, params) {
    const { relPath } = await takenPlace(folder, params.path);
    await explorer(folder).delete({ path: relPath });
    onChanged();
    return { deleted: true };
  }

  async function get(folder, params, { actor }) {
    const { relPath, realPath } = await place(folder, params.path);
    const read = await explorer(folder).readFileBytesForRecovery({ path: realPath, maxBytes: REMOTE_LIMITS.FILE_CARRY_MAX_BYTES });
    if (read.reason === 'too_large') throw remoteError('payload_too_large', 'file_too_big');
    if (read.kind !== 'file' || !read.bytes) throw noFile();
    if ((await place(folder, params.path)).realPath !== realPath) throw noFile();
    const name = relPath.slice(relPath.lastIndexOf('/') + 1);
    const type = kindOf(name, read.bytes);
    // Asked again when the phone reads it: the chat may be locked or reading turned off by then (JB-512).
    const stillAllowed = () => { files.requireOpen(params); return true; };
    const { asset_id: assetId } = assets.stage(actor, { bytes: read.bytes, name, mime: type.mime, stillAllowed });
    return { asset_id: assetId, name, size: read.bytes.length, ...type };
  }

  async function put(folder, params, { actor }) {
    const carried = assets.carried(actor, params.asset_id, PROJECT_FILE_SCOPE);
    // Let go of whatever comes of it: a phone sends the file again, and refused ones would fill the room for the next.
    try {
      const relPath = await freePlace(folder, params.path);
      const written = await explorer(folder).writeFileBytesForRecovery({
        path: relPath, bytes: carried.bytes, maxBytes: REMOTE_LIMITS.FILE_CARRY_MAX_BYTES,
        expectedState: stateOfCapture({ kind: 'missing', bytes: null }),
      });
      if (written.written !== true) throw remoteError('invalid_request', 'name_taken');
      onChanged();
      return { path: relPath };
    } finally { carried.done(); }
  }

  return Object.freeze({
    handlers: Object.freeze({
      'files.search': within(find),
      'files.open': within(open),
      'files.save': within(save),
      'files.create': within(create),
      'files.move': within(move),
      'files.trash': within(trash),
      'files.get': within(get),
      'files.put': within(put),
    }),
  });
}

module.exports = { createRemoteFilesEditAdapter, lineEndsOf };
