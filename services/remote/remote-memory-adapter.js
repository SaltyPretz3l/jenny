'use strict';

// What Jenny remembers, from a phone with Full control (row 277, G24): the approved memories and the ones waiting for
// the owner, through the methods of the Settings > Memory page. A memory taken from a chat phones may not see is not
// there for them. Forgetting can be undone; erasing for good, clearing and exporting stay on the PC.
const { remoteError, isRemoteError } = require('./remote-errors');
const { cleanText } = require('./remote-snapshot-projector');
const { multiline } = require('./remote-board-parts');

const ROWS_MAX = 500;
const TEXT_MAX = 4000;
// The most text of one answer, the newest first.
const LIST_CHARS_MAX = 500_000;
const REFUSED = Object.freeze({ protected: 'memory_protected', not_found: 'not_found' });

function createRemoteMemoryAdapter({ backendService, sessionAccess } = {}) {
  if (!backendService || !sessionAccess) throw new TypeError('the memory adapter needs the backend and session access');

  // A chat that is gone hides nothing: its memories are the owner's still.
  const fromHiddenChat = (...ids) => ids.some((id) => typeof id === 'string' && id !== '' && sessionAccess.isHidden(id));

  function projectNames() {
    const names = new Map();
    try { for (const project of backendService.projectService?.list?.() || []) names.set(project.id, cleanText(project.name, 120)); } catch { /* ids only */ }
    return names;
  }

  async function ask(work) {
    try { return await work(); } catch (err) { throw isRemoteError(err) ? err : remoteError('not_reachable', 'memory'); }
  }

  const shown = (row) => row && typeof row === 'object' && !fromHiddenChat(row.session_id, row.scope_session_id);
  const approvedRows = async () => ((await backendService.listApprovedMemories())?.memories || []).filter(shown);
  const waitingRows = async () => ((await backendService.listPendingMemories())?.candidates || []).filter(shown);

  function fitting(rows) {
    let left = LIST_CHARS_MAX;
    const end = rows.slice(0, ROWS_MAX).findIndex((row) => { left -= Math.min(TEXT_MAX, String(row.lesson_text || '').length); return left < 0; });
    return rows.slice(0, end < 0 ? ROWS_MAX : end);
  }

  async function list() {
    return ask(async () => {
      const status = await backendService.getMemoryStatus();
      if (status?.available !== true) return { available: false, memories: [], waiting: [] };
      const [rows, candidates] = await Promise.all([approvedRows(), waitingRows()]);
      const names = projectNames();
      const [memories, waiting] = [fitting(rows), fitting(candidates)];
      const base = (row) => ({
        project_id: String(row.project_id || ''), project_name: names.get(row.project_id) || '',
        text: multiline(row.lesson_text, TEXT_MAX), kind: cleanText(row.lesson_kind, 40),
      });
      return {
        available: true,
        memories: memories.map((row) => ({
          ...base(row), memory_id: row.id, revision: row.revision, updated_at: cleanText(row.updated_at, 40),
          always_on: row.always_on === true,
        })),
        more: rows.length > memories.length,
        waiting: waiting.map((row) => ({
          ...base(row), session_id: String(row.session_id || ''), fingerprint: String(row.content_fingerprint || ''),
        })),
      };
    });
  }

  async function requireShown(params) {
    const row = (await approvedRows()).find((entry) => entry.id === params.memory_id && entry.project_id === params.project_id);
    if (!row) throw remoteError('not_found');
  }

  // `done` is the word the method answers a success with.
  function settled(answer, done) {
    if (answer?.[done] === true || answer?.status === 'saved') {
      return { done: true, change_id: answer.undoable === false ? '' : cleanText(answer.operation_id, 128) };
    }
    if (answer?.status === 'conflict') throw remoteError('stale_approval', 'memory_changed');
    const reason = REFUSED[answer?.reason];
    if (reason === 'not_found') throw remoteError('not_found');
    if (answer?.status === 'refused') throw remoteError('invalid_request', reason || 'memory_refused');
    throw remoteError('not_reachable', 'memory');
  }

  const update = (_actor, params) => ask(async () => {
    if (params.text === undefined && params.always_on === undefined) throw remoteError('invalid_request', 'bad_params');
    await requireShown(params);
    const patch = {};
    if (params.text !== undefined) patch.lesson_text = params.text;
    if (params.always_on !== undefined) patch.always_on = params.always_on;
    return settled(await backendService.updateApprovedMemory(params.memory_id, patch, params.project_id, { expectedRevision: params.revision }), 'updated');
  });

  const forget = (_actor, params) => ask(async () => {
    await requireShown(params);
    return settled(await backendService.deleteApprovedMemory(params.memory_id, params.project_id, { expectedRevision: params.revision }), 'deleted');
  });

  const undo = (_actor, params) => ask(async () => settled(await backendService.undoApprovedMemoryChange(params.change_id, params.project_id), 'undone'));

  const decide = (_actor, params) => ask(async () => {
    const waiting = (await waitingRows()).some((row) => row.session_id === params.session_id && row.content_fingerprint === params.fingerprint);
    if (!waiting) throw remoteError('not_found');
    const args = [params.session_id, params.fingerprint, params.project_id];
    return params.keep
      ? settled(await backendService.acceptPendingMemory(...args), 'accepted')
      : settled(await backendService.deletePendingMemory(...args), 'deleted');
  });

  return Object.freeze({
    handlers: Object.freeze({
      'memory.list': list, 'memory.update': update, 'memory.forget': forget, 'memory.undo': undo, 'memory.decide': decide,
    }),
  });
}

module.exports = { createRemoteMemoryAdapter };
