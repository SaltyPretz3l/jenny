'use strict';

// The boundary every project file of a paired phone goes through: reading (row 229), and with Full control (row 277)
// opening a project without a chat, writing, Git and the terminal.
//
// A phone never names a folder. It names a chat (`session_id`), whose own authority names the folder, its worktree
// when it has one; or, with Full control, a project (`project_id`). On every command, in this order:
// 1. the chat is visible to a phone, else not_found; a project is one of Jenny's;
// 2. the owner's switch is on, read now, else desktop_only / files_off;
// 3. the path is a plain relative one: no `..`, drive, share, `:` or control character;
// 4. the path as asked, and the real path once links and short names are followed, are inside the folder and not
//    private. Private is a credential folder, `.git` or `.jenny` (which holds what Jenny made in every chat of the
//    project, also in a locked-down one) anywhere on the path, or a file name on the broad list of
//    services/tools/sensitive-paths.js. That list applies here whatever the desktop's own guard switch says.
// Chat, project and switch are asked again once the command is done. No path, name or query is logged, and a refusal
// carries a code word only.
const nodeFs = require('node:fs');
const nodePath = require('node:path');
const { remoteError, isRemoteError } = require('./remote-errors');
const { isSensitiveBasenameBroad, isSensitiveDirectoryName } = require('../tools/sensitive-paths');
const { resolveContained } = require('../workspace-git-change-summary');
const { normalizeWorkspaceRelPath } = require('../workspace-ide-path-guard');
const { WORKSPACE_FS_ERROR_CODES: CODES } = require('../workspace-ide-errors');
const { PROJECT_ERROR_CODES } = require('../backend/error-codes');

const NO_FILE_CODES = new Set([
  CODES.NOT_FOUND, CODES.NOT_A_FILE, CODES.NOT_A_DIRECTORY, CODES.PATH_INVALID, CODES.PATH_OUTSIDE_ROOT,
]);

// The name Windows opens for a part: no `:stream`, no dots or spaces at its end.
function plainName(part) {
  return part.split(':', 1)[0].replace(/[. ]+$/u, '');
}

// What one folder may hold and still be moved or deleted as a whole from a phone.
const TREE_MAX = 20000;

const OWN_FOLDERS = new Set(['.git', '.jenny']);

// `directory`: the last part is a folder, so only the folder names apply to it.
function isPrivatePath(relPath, { directory = false } = {}) {
  const parts = String(relPath || '').split(/[\\/]+/u).map(plainName).filter(Boolean);
  if (parts.some((name) => OWN_FOLDERS.has(name.toLowerCase()) || isSensitiveDirectoryName(name))) return true;
  return !directory && parts.length > 0 && isSensitiveBasenameBroad(parts.at(-1));
}

function hasOddCharacter(value) {
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (ch === ':' || code < 32 || (code >= 127 && code <= 159)) return true;
  }
  return false;
}

const noFile = () => remoteError('not_found', 'no_file');
const noFolder = () => remoteError('not_found', 'no_folder');
const unreachable = () => remoteError('not_reachable', 'folder');
const privateFile = () => remoteError('desktop_only', 'private_file');

function mapError(err) {
  if (isRemoteError(err)) return err;
  return NO_FILE_CODES.has(err?.code) ? noFile() : unreachable();
}

function cleanPath(value) {
  if (typeof value !== 'string' || hasOddCharacter(value)) throw noFile();
  try { return normalizeWorkspaceRelPath(value); } catch { throw noFile(); }
}

function createRemoteFilesPlace({ backendService, sessionAccess, isEnabled = () => true, treeMax = TREE_MAX } = {}) {
  if (!backendService || !sessionAccess) throw new TypeError('project files need the backend and session access');

  function requireOpen(target) {
    if (target.session_id !== undefined) sessionAccess.requireVisible(target.session_id);
    if (isEnabled() !== true) throw remoteError('desktop_only', 'files_off');
  }

  function captureOf(target) {
    const owner = backendService.projectAuthority;
    if (target.session_id !== undefined) return owner.captureSession(target.session_id);
    try {
      return owner.captureProject(target.project_id);
    } catch (err) {
      if (err?.code === PROJECT_ERROR_CODES.NOT_FOUND) throw remoteError('not_found');
      throw err;
    }
  }

  // -> { root, rootId, authority, sessionId }
  function folderOf(target) {
    let authority;
    try {
      authority = captureOf(target);
    } catch (err) {
      throw isRemoteError(err) ? err : unreachable();
    }
    const root = typeof authority?.root_path === 'string' ? authority.root_path.trim() : '';
    if (!root) throw noFolder();
    if (!nodePath.isAbsolute(root)) throw unreachable();
    // Inside a `.git` no path a phone names would show that it is Git's own (JB-477).
    if (root.split(/[\\/]+/u).some((part) => plainName(part).toLowerCase() === '.git')) throw privateFile();
    return { root, rootId: String(authority.root_id || 'remote-files'), authority, sessionId: target.session_id || '' };
  }

  // Runs a command inside the boundary. A phone asks what changed for every chat it opens, so there a chat with no
  // folder is an answer.
  function within(handler, withoutFolder = null) {
    return async (actor, params = {}, context = {}) => {
      requireOpen(params);
      let answer;
      try {
        answer = await handler(folderOf(params), params, { actor, ...context });
      } catch (err) {
        if (!withoutFolder || err?.detail !== 'no_folder') throw mapError(err);
        answer = withoutFolder;
      }
      requireOpen(params);
      return answer;
    };
  }

  // Steps 3 and 4 for one path. A private name is refused before the disk is asked whether it exists.
  async function place(folder, value, { directory = false } = {}) {
    const relPath = cleanPath(value);
    if (isPrivatePath(relPath, { directory })) throw privateFile();
    const resolved = await resolveContained(folder.root, relPath);
    if (!resolved.ok) throw resolved.reason === 'path_outside_workspace' ? noFile() : unreachable();
    const realPath = nodePath.relative(resolved.rootReal, resolved.real).replace(/\\/g, '/');
    if (isPrivatePath(realPath, { directory })) throw privateFile();
    // `realPath` is inside the folder too: the file itself, where `relPath` may be a link to it.
    return { relPath, realPath, exists: resolved.exists };
  }

  // Where a listed file really is. A private one is not refused here, as its row is listed; it is only never shown.
  async function lookAt(folder, relPath) {
    const resolved = await resolveContained(folder.root, relPath);
    if (!resolved.ok) return { exists: false, hidden: true };
    return { exists: resolved.exists, hidden: isPrivatePath(relPath) || isPrivatePath(nodePath.relative(resolved.rootReal, resolved.real)) };
  }

  // JB-482: moving or deleting a folder takes everything in it, so all of it must be open to a phone. Links are not
  // followed; one that leads out or to a private place refuses too, as does anything that cannot be looked through.
  async function requireOpenTree(folder, relPath) {
    const waiting = [relPath];
    let left = treeMax;
    try {
      while (waiting.length) {
        const dir = waiting.pop();
        for await (const entry of await nodeFs.promises.opendir(nodePath.join(folder.root, ...dir.split('/')))) {
          left -= 1;
          const child = `${dir}/${entry.name}`;
          const directory = entry.isDirectory();
          if (left < 0 || isPrivatePath(child, { directory })) throw privateFile();
          if (directory) waiting.push(child);
          else if (entry.isSymbolicLink()) {
            const at = await lookAt(folder, child);
            if (at.hidden || !at.exists) throw privateFile();
          }
        }
      }
    } catch {
      throw privateFile();
    }
  }

  return Object.freeze({ within, place, lookAt, folderOf, requireOpen, requireOpenTree });
}

module.exports = {
  createRemoteFilesPlace, cleanPath, isPrivatePath, noFile, privateFile, unreachable,
};
