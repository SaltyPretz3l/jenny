'use strict';

// Undoing what Jenny changed in a chat's files, from a phone with Full control (row 277, G18). The engine keeps a journal
// of every change she made with her file tools and does the undoing; this only names the chat's own changes, says what
// an undo would do, and asks for it. A file that changed since is left as it is unless nothing else is asked.
//
// The engine undoes in the folder the PC has open, as its own Changes panel does, so another project has to be opened
// there first.
const nodePath = require('node:path');
const { remoteError } = require('./remote-errors');
const { word } = require('./remote-snapshot-projector');
const { isPrivatePath, privateFile } = require('./remote-files-place');
const { METHODS, callRecoveryRpc } = require('../workspace-recovery-ipc-handlers');

const LIST_MAX = 50;
const FILES_MAX = 50;
const REMOVES = new Set(['remove_created', 'remove_empty_parent']);
const HIDDEN_KINDS = new Set(['move_to_stage', 'remove_empty_parent']);

function createRemoteUndoAdapter({ backendService, files, onChanged = () => {}, call = callRecoveryRpc } = {}) {
  if (!backendService || !files) throw new TypeError('the undo adapter needs the backend and the files');

  function isOpenHere(folder) {
    const open = String(backendService.configService?.getToolsWorkspaceRoot?.() || '').trim();
    return Boolean(open) && nodePath.relative(open, folder.root) === '';
  }

  const fileName = (path) => ({ path, ...(isPrivatePath(path) ? { private: true } : {}) });

  function pathsOf(metadata) {
    const diffs = [...(Array.isArray(metadata.diffs) ? metadata.diffs : []), metadata.diff].filter(Boolean);
    return [...new Set(diffs.map((entry) => entry.path).filter((path) => typeof path === 'string' && path))];
  }

  // The changes this chat's own tool results name, newest first.
  async function changesOf(sessionId) {
    const stored = await backendService.getSessionMessages(sessionId);
    const rows = Array.isArray(stored?.data) ? stored.data : [];
    const found = new Map();
    for (let index = rows.length - 1; index >= 0 && found.size < LIST_MAX; index -= 1) {
      const metadata = rows[index]?.tool_result?.metadata;
      const id = String(metadata?.workspace_change_set?.change_set_id || '').toLowerCase();
      if (id && !found.has(id)) found.set(id, { change_set_id: id, files: pathsOf(metadata) });
    }
    return found;
  }

  const refusal = (answer) => remoteError('not_reachable', (word(answer?.reason) || 'undo').slice(0, 48));

  async function list(folder, params) {
    if (!isOpenHere(folder)) return { available: false, reason: 'project_not_open', edits: [] };
    const [mine, journal] = await Promise.all([changesOf(params.session_id), call(backendService, METHODS.list, {})]);
    if (journal.ok !== true) throw refusal(journal);
    const known = new Map(journal.change_sets.map((row) => [row.change_set_id, row]));
    const edits = [...mine.values()].filter((entry) => known.get(entry.change_set_id)?.state === 'committed').map((entry) => {
      const row = known.get(entry.change_set_id);
      return {
        change_set_id: entry.change_set_id, at: row.updated_at, files: entry.files.slice(0, FILES_MAX).map(fileName), file_count: entry.files.length,
        undone: row.restore_status === 'committed',
      };
    });
    return { available: true, reason: '', edits };
  }

  // What an undo would do now. Only a change this chat made is ever looked at.
  async function review(folder, params) {
    if (!isOpenHere(folder)) throw remoteError('desktop_only', 'project_not_open');
    if (!(await changesOf(params.session_id)).has(params.change_set_id)) throw remoteError('not_found', 'edit');
    const answer = await call(backendService, METHODS.preflight, { change_set_id: params.change_set_id });
    if (answer.ok !== true) throw refusal(answer);
    return answer;
  }

  // Either name of a step, as written and where it really lies (JB-515).
  async function isPrivateStep(folder, step) {
    const directory = step.kind === 'remove_empty_parent';
    for (const path of [step.to_relative_path, step.from_relative_path].filter(Boolean)) {
      if (isPrivatePath(path, { directory }) || (!directory && (await files.lookAt(folder, path)).hidden)) return true;
    }
    return false;
  }

  async function preview(folder, params) {
    const plan = await review(folder, params);
    const changed = new Set(plan.conflicts.map((row) => row.inverse_step_id));
    const steps = plan.inverse_plan.filter((step) => !HIDDEN_KINDS.has(step.kind));
    const hidden = await Promise.all(steps.slice(0, FILES_MAX).map((step) => isPrivateStep(folder, step)));
    return {
      files: steps.slice(0, FILES_MAX).map((step, index) => ({
        path: step.to_relative_path || step.from_relative_path || '',
        ...(hidden[index] ? { private: true } : {}),
        effect: REMOVES.has(step.kind) ? 'removed' : 'put_back',
        ...(changed.has(step.inverse_step_id) ? { changed_since: true } : {}),
      })),
      file_count: steps.length, changed_since: changed.size,
    };
  }

  async function undo(folder, params) {
    const plan = await review(folder, params);
    for (const step of plan.inverse_plan) if (await isPrivateStep(folder, step)) throw privateFile();
    if (plan.conflicts.length && params.skip_changed !== true) throw remoteError('stale_approval', 'files_changed');
    const answer = await call(backendService, METHODS.undo, {
      change_set_id: params.change_set_id, decisions: Object.fromEntries(plan.conflicts.map((row) => [row.inverse_step_id, 'skip'])),
    });
    onChanged();
    if (answer.ok !== true) throw refusal(answer);
    return { complete: answer.status === 'committed', restored: answer.restored.length, skipped: answer.skipped.length };
  }

  const { within } = files;
  return Object.freeze({ handlers: Object.freeze({ 'edits.list': within(list), 'edits.preview': within(preview), 'edits.undo': within(undo) }) });
}

module.exports = { createRemoteUndoAdapter };
