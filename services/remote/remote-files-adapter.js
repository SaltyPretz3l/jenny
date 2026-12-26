'use strict';

// Reading project files from a paired phone (row 229): the folders and text files of the folder a visible chat is bound
// to, or with Full control (row 277) of a project, and what changed in a chat's folder. Nothing here writes. Every
// command goes through the boundary in remote-files-place.js.
const { remoteError } = require('./remote-errors');
const { REMOTE_LIMITS } = require('./remote-limits');
const {
  collectEdits, commitDiff, editDiff, hiddenDiff, pathKey, placeOf,
} = require('./remote-files-changes');
const { resolveContained } = require('../workspace-git-change-summary');
const { createRemoteFilesPlace, isPrivatePath, noFile, privateFile, unreachable } = require('./remote-files-place');

const FIND_MAX_FILES = 20000;
const FIND_BUDGET_MS = 2000;
// A find is asked again with every letter; the walk it filters is kept this long, for one folder.
const WALK_FRESH_MS = 10000;
const CHANGES_SCHEMA = 1;
// Counting the lines of stored edits compares texts on the desktop's own thread. Files past this budget have no counts.
const COUNT_BUDGET_MS = 150;
const KINDS = Object.freeze({ directory: 'dir', file: 'file', symlink: 'link' });

// Lets the desktop's own explorer service read one folder it does not have open.
function fixedRoot({ root, rootId }) {
  return () => ({
    acquireOperation: () => ({
      acquired: true,
      context: { rootPath: root, rootId, generation: 1, phase: 'ready' },
      isCurrent: () => true,
      release() {},
    }),
  });
}

function createRemoteFilesAdapter({
  backendService,
  sessionAccess,
  isEnabled = () => true,
  files = createRemoteFilesPlace({ backendService, sessionAccess, isEnabled }),
  now = Date.now,
  createExplorer = (options) => new (require('../workspace-ide-service').WorkspaceIdeService)(options),
  createReader = (options) => require('../project-file-preview-service').createProjectFilePreviewService(options),
} = {}) {
  if (!backendService || !sessionAccess) throw new TypeError('the files adapter needs the backend and session access');
  const { within, place, lookAt } = files;
  let walk = null; // { key, at, promise } of the newest find
  let walkTimer = null;

  function dropWalk() {
    clearTimeout(walkTimer);
    walk = null;
  }

  function explorer(folder) {
    return createExplorer({
      configService: { getToolsWorkspaceRoot: () => folder.root }, rootContextProvider: fixedRoot(folder),
    });
  }

  function entryOf(entry) {
    const kind = KINDS[entry.kind];
    if (!kind) return null;
    // A link may lead to either, so both sets of names apply to it.
    const hidden = isPrivatePath(entry.name, { directory: kind === 'dir' });
    return { name: entry.name, kind, ...(hidden ? { private: true } : {}) };
  }

  async function list(folder, params) {
    const relPath = params.path ? (await place(folder, params.path, { directory: true })).relPath : '';
    const listed = await explorer(folder).listDirectory({ path: relPath, maxEntries: REMOTE_LIMITS.FILE_LIST_MAX });
    return { path: relPath, entries: listed.entries.map(entryOf).filter(Boolean), truncated: listed.truncated === true };
  }

  function walkFiles(folder) {
    if (walk && walk.key === folder.root && now() - walk.at < WALK_FRESH_MS) return walk.promise;
    const mine = { key: folder.root, at: now(), promise: null };
    mine.promise = explorer(folder).listAllFiles({ maxFiles: FIND_MAX_FILES, maxDurationMs: FIND_BUDGET_MS, skip: isPrivatePath })
      .then((result) => ({ files: result.files.filter((file) => !isPrivatePath(file)), truncated: result.truncated === true }))
      .catch((err) => {
        if (walk === mine) walk = null;
        throw err;
      });
    dropWalk();
    walk = mine;
    walkTimer = setTimeout(dropWalk, WALK_FRESH_MS);
    walkTimer.unref?.();
    return mine.promise;
  }

  // Names that start with the words first, then names that hold them, then (for a query with a `/`) whole paths.
  async function find(folder, params) {
    const wanted = params.query.trim().replace(/\\/g, '/').toLowerCase();
    if (!wanted) throw remoteError('invalid_request', 'bad_params');
    const { files, truncated } = await walkFiles(folder);
    const first = [];
    const second = [];
    for (const file of files) {
      const text = (wanted.includes('/') ? file : file.slice(file.lastIndexOf('/') + 1)).toLowerCase();
      const at = text.indexOf(wanted);
      if (at === 0) first.push(file); else if (at > 0) second.push(file);
    }
    const found = first.concat(second);
    return {
      results: found.slice(0, REMOTE_LIMITS.FILE_FIND_MAX).map((path) => ({ path })),
      truncated: truncated || found.length > REMOTE_LIMITS.FILE_FIND_MAX,
    };
  }

  // The text a phone gets: whole lines only, and no more of them than the bound.
  function boundedText(content, cut) {
    let text = content.replace(/\r\n?/g, '\n');
    if (cut && text.includes('\n')) text = text.slice(0, text.lastIndexOf('\n') + 1);
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    const tooMany = lines.length > REMOTE_LIMITS.FILE_READ_MAX_LINES;
    const shown = tooMany ? lines.slice(0, REMOTE_LIMITS.FILE_READ_MAX_LINES) : lines;
    return { text: shown.join('\n'), line_count: shown.length, truncated: cut || tooMany };
  }

  async function read(folder, params) {
    const { relPath } = await place(folder, params.path);
    const reader = createReader({
      maxReadBytes: REMOTE_LIMITS.FILE_READ_MAX_BYTES,
      resolveRoot: () => folder.root,
      // Asked again by the reader for the very path it is about to open.
      refusePath: (realPath) => { if (isPrivatePath(realPath)) throw privateFile(); },
    });
    const file = await reader.readText({ path: relPath });
    if (file.editable !== true) return { path: relPath, kind: 'other' };
    return { path: relPath, kind: 'text', ...boundedText(file.content, file.truncated === true) };
  }

  // The uncommitted files of the folder, or null when Git cannot say.
  async function gitFiles(sessionId) {
    const service = backendService.chatWorkspace;
    if (!service || typeof service.listChanges !== 'function') return null;
    let answer;
    try {
      answer = await service.listChanges({ schema_version: CHANGES_SCHEMA, session_id: sessionId, scope: 'working_tree' });
    } catch {
      return null;
    }
    const usable = answer?.ok === true && (answer.state === 'available' || answer.state === 'stale');
    return usable && Array.isArray(answer.data?.files) ? { files: answer.data.files, truncated: answer.data.truncated === true } : null;
  }

  // As the snapshot does (JB-449, JB-518): every path a call gave must be in the folder once links are followed.
  // `checked`: the paths of this request, since a chat edits the same file many times.
  async function isInside(folder, input, checked) {
    for (const given of [input.file_path, input.path]) {
      if (typeof given !== 'string' || !given.trim()) continue;
      if (!checked.has(given)) {
        const found = placeOf(given, folder.root);
        checked.set(given, found ? resolveContained(folder.root, found) : { ok: false });
      }
      if (!(await checked.get(given)).ok) return false;
    }
    return true;
  }

  async function storedEdits(sessionId, folder) {
    const stored = await backendService.getSessionMessages(sessionId);
    const edits = collectEdits(stored?.data, folder.root);
    const checked = new Map();
    await Promise.all([...edits].map(async ([key, edit]) => {
      const inside = await Promise.all(edit.calls.map((call) => isInside(folder, call.input, checked)));
      edit.calls = edit.calls.filter((_call, index) => inside[index]);
      if (!edit.calls.length) edits.delete(key);
    }));
    return edits;
  }

  const hiddenByName = (file) => isPrivatePath(file.path) || Boolean(file.orig_path && isPrivatePath(file.orig_path));

  function gitRow(file, inChat) {
    return {
      path: file.path,
      added: file.additions ?? null,
      removed: file.deletions ?? null,
      change: file.change,
      in_chat: inChat,
    };
  }

  const newMemo = () => ({ realRootRoot: null, realRoot: null, byPath: new Map() });

  // Only numbers leave here. `spend(run)` runs a step inside the budget, or answers null once it is used up.
  function editRow(folder, edit, sensitiveMemo, spend) {
    const options = { rootPath: folder.root, sensitiveMemo, sensitive: isPrivatePath(edit.path) };
    let added = 0;
    let removed = 0;
    for (const call of edit.calls) {
      const diff = spend(() => editDiff(call, options) || { added: 0, removed: 0 });
      if (!diff) { added = null; removed = null; break; }
      added += diff.added || 0;
      removed += diff.removed || 0;
    }
    return { path: edit.path, added, removed, change: 'modified', in_chat: true };
  }

  // The chat's own files first, then what else changed in the folder.
  async function changes(folder, params) {
    const [edits, git] = await Promise.all([storedEdits(params.session_id, folder), gitFiles(params.session_id)]);
    const uncommitted = new Map((git ? git.files : []).map((file) => [pathKey(file.path), file]));
    const found = [];
    for (const [key, edit] of edits) {
      found.push({ edit, file: uncommitted.get(key) || null });
      uncommitted.delete(key);
    }
    for (const file of uncommitted.values()) found.push({ edit: null, file });
    const sensitiveMemo = newMemo();
    let spent = 0;
    const spend = (run) => {
      if (spent >= COUNT_BUDGET_MS) return null;
      const from = now();
      const result = run();
      spent += now() - from;
      return result;
    };
    const files = [];
    for (const { edit, file } of found.slice(0, REMOTE_LIMITS.FILE_CHANGES_MAX)) {
      files.push(file ? gitRow(file, edit !== null) : editRow(folder, edit, sensitiveMemo, spend));
      if (!file) await new Promise(setImmediate); // The desktop gets its turn between files.
    }
    return { files, truncated: found.length > files.length || Boolean(git && git.truncated) };
  }

  // The chat's own edits of one file, oldest first: the newest of them that fit, and `truncated` when some did not.
  // `hidden` is what lookAt found about the real place.
  function editsAnswer(folder, edit, { exists, hidden }) {
    const options = { rootPath: folder.root, sensitiveMemo: newMemo(), sensitive: hidden || isPrivatePath(edit.path) };
    const calls = edit.calls.slice(-REMOTE_LIMITS.FILE_CHANGE_EDITS_MAX);
    const diffs = [];
    let room = REMOTE_LIMITS.FILE_CHANGE_EDITS_CHARS;
    let left = calls.length;
    while (left > 0 && room > 0) {
      left -= 1;
      const diff = editDiff(calls[left], options);
      if (!diff) continue;
      room -= diff.unified.length;
      if (room >= 0 || !diffs.length) diffs.unshift(diff); else left += 1;
    }
    if (!diffs.length) throw noFile();
    return {
      path: edit.path,
      exists,
      since: 'edits',
      diffs,
      truncated: left > 0 || edit.calls.length > calls.length,
    };
  }

  // Only a path in the merged list has a change to show.
  async function change(folder, params) {
    const key = pathKey(params.path);
    const [edits, git] = await Promise.all([storedEdits(params.session_id, folder), gitFiles(params.session_id)]);
    const edit = edits.get(key) || null;
    const file = (git ? git.files : []).find((row) => pathKey(row.path) === key) || null;
    if (!file && !edit) throw noFile();
    const relPath = file ? file.path : edit.path;
    const { exists, hidden } = await lookAt(folder, relPath);
    if (!file) return editsAnswer(folder, edit, { exists, hidden });
    const counts = { added: file.additions ?? null, removed: file.deletions ?? null };
    const closed = () => ({ path: relPath, exists, since: 'commit', diff: hiddenDiff(relPath, counts.added, counts.removed) });
    if (hidden || hiddenByName(file)) return closed();
    const answer = await backendService.chatWorkspace.getChangeDiff({
      schema_version: CHANGES_SCHEMA, session_id: params.session_id, path: relPath, scope: 'working_tree',
    }).catch(() => null);
    if (answer?.ok !== true) {
      if (edit) return editsAnswer(folder, edit, { exists, hidden });
      throw answer?.reason === 'path_not_changed' ? noFile() : unreachable();
    }
    // Git was asked again just now, so the file may have been renamed since the list was made.
    if (hiddenByName(answer)) return closed();
    if (answer.binary === true) return { path: relPath, exists, kind: 'other' };
    return { path: relPath, exists, since: 'commit', diff: commitDiff(relPath, answer, counts) };
  }

  return Object.freeze({
    handlers: Object.freeze({
      'files.list': within(list),
      'files.find': within(find),
      'files.read': within(read),
      'files.changes': within(changes, { files: [], truncated: false, folder: false }),
      'files.change': within(change),
    }),
    // A file was made, moved or deleted: the next find walks again.
    changed: dropWalk,
    dispose: dropWalk,
  });
}

module.exports = { createRemoteFilesAdapter, isPrivatePath };
