'use strict';

// Row 257 Wave 5: Settings > Extensions > Specialists and the pickers (`specialists.*`). The renderer names a project
// and a specialist; folders and files come from their owners. A definition is a file anyone could have written, so
// hidden characters are written out in what the owner reads, and the text is escaped in the renderer. A refusal
// resolves `{ ok: false, code }`; nothing here throws, and no path or text is logged.

const { registerIpcInvokeHandlers } = require('../../ipc-contract');
const { showHidden } = require('../../workspace-project-hooks');
const { BUILTINS } = require('../../specialists/specialist-builtins');
const { createSpecialistImporter } = require('../../specialists/specialist-importer');
const { createSpecialistMemoryClient } = require('../../specialists/specialist-memory-client');
const { helperToolNames } = require('../../specialists/specialist-policy');

const refusal = (code, extra = {}) => ({ ok: false, code, ...extra });
const textOf = (value) => (typeof value === 'string' ? value : '');
const shown = (value) => (typeof value === 'string' ? showHidden(value) : Array.isArray(value) ? value.map(shown)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shown(item)])) : value);

// Its current bytes are the ones the owner approved. Until an edit is reviewed there is nothing to keep its notes for.
const isApproved = (row) => ['ready', 'off'].includes(row.status);
const rowView = (row) => ({ ref: row.ref, origin: row.origin, id: row.id, file: row.file, status: row.status, code: row.code, field: row.field,
  applies: row.applies === true, shadowed: row.shadowed === true, name: row.definition ? shown(row.definition.name) : '',
  description: row.definition ? shown(row.definition.description) : '', mode: row.definition?.mode || '',
  copiesChat: row.definition?.context === 'fork' });

/**
 * @param {object} deps
 * @param {object} deps.service the backend service (`service.specialists`)
 * @param {(options: object) => Promise<{ canceled: boolean, filePaths: string[] }>} [deps.showOpenDialog]
 */
function createSpecialistHandlers({ service, showOpenDialog = null }) {
  const notes = createSpecialistMemoryClient(service);
  let importer = null;
  const own = () => service.specialists;
  const guard = (action) => async (_event, payload) => {
    if (!own()?.enabled()) return refusal('disabled');
    try { return await action(payload && typeof payload === 'object' ? payload : {}); }
    catch (_error) {
      service._emitServiceLog?.('WARN', 'specialist.settings_failed', {});
      return refusal('failed');
    }
  };
  const projectId = (payload) => textOf(payload.projectId).trim();

  function view(payload) {
    const { project, personal, builtin } = own().registry.list(projectId(payload));
    const group = ({ state, rows }) => ({ state, rows: rows.map(rowView) });
    return { ok: true, enabled: true, project: group(project), personal: group(personal), builtin: group(builtin) };
  }
  // A change answers with the new list, so the page never shows what is no longer so.
  const change = (action) => guard(async (payload) => {
    const result = await action(payload);
    return result.ok ? { ...view(payload), ...(result.ref ? { ref: result.ref } : {}),
      ...(result.approved === false ? { needs_review: true } : {}), ...(result.notesLeft ? { notes_left: true } : {}) } : result;
  });

  // The hooks of a listed file as they are now, with their scripts; `ok: false` when a script changed while it was read.
  async function hooksOf(row, id) {
    if (!row.definition.hooks.length) return { ok: true, on: true, hooks: [] };
    const answer = await service.projectHookEvents?.reviewHooks({ root: own().registry.hooksRoot(row.ref, id),
      projectRoot: own().authorityFor(id).root_path, hooks: row.definition.hooks, files: row.hookFiles || {} });
    if (!answer) return refusal('unavailable');
    const same = answer.hooks.every((hook) => hook.files.every((file) => (file.sha256 || '') === (row.hookFiles?.[file.path] || '')));
    return same ? { ok: true, ...answer } : refusal('changed');
  }

  // Approved for the version the page showed. A hook that could not run as written is not worth an approval.
  async function approve(payload) {
    const id = projectId(payload);
    const row = own().registry.find(textOf(payload.ref), id);
    if (row?.definition) {
      const answer = await hooksOf(row, id);
      if (!answer.ok) return answer;
      if (answer.hooks.some((hook) => hook.code || hook.files.some((file) => file.code))) return refusal('hook_file');
    }
    return own().registry.approve(textOf(payload.ref), id, textOf(payload.version));
  }

  async function review(payload) {
    const id = projectId(payload);
    const answer = own().registry.review(textOf(payload.ref), id);
    if (!answer.ok) return answer;
    const hooks = await hooksOf(answer.row, id);
    if (!hooks.ok) return hooks;
    const { row, before, approvedBefore, changedScripts, shadows } = answer;
    const { instructions, ...definition } = row.definition;
    // What it may use in a chat with everything on; a chat can only allow less. One that sets no mode reads, unless it
    // is started to edit files: what it gets on top then is part of what the owner approves.
    const accessWhen = (writes) => own().accessIn({ definition: row.definition, authority: own().authorityFor(id), writes, memory: Boolean(row.definition.memoryScope) });
    const access = accessWhen(row.definition.mode === 'write');
    const writeTools = row.definition.mode ? [] : accessWhen(true).tools.filter((name) => !access.tools.includes(name));
    return { ok: true, row: rowView(row), sha256: row.sha256, version: row.version || row.sha256, definition: shown(definition), instructions: showHidden(instructions),
      // The editor writes the file back, so it gets the text itself; the page shows the line above.
      source: { fields: definition, instructions },
      before: before ? { definition: shown({ ...before, instructions: undefined }), instructions: showHidden(before.instructions) } : null,
      hooks: shown(hooks.hooks.map(({ files, ...hook }) => ({ ...hook, files: files.map(({ sha256: _sha256, ...file }) => file) }))), hooksOn: hooks.on,
      approvedBefore, changedScripts: shown(changedScripts), shadows, access: { tools: access.tools, writeTools, skills: access.skills,
        missing: shown(access.missing.filter((entry) => entry.kind !== 'tool' || !writeTools.includes(entry.name))) } };
  }

  // The file goes first: one that can't be moved keeps its notes. Notes that then can't be removed stay on the Memory
  // page as those of a specialist that is gone, and the answer says so.
  async function remove(payload) {
    const id = projectId(payload);
    const row = own().registry.findFile(textOf(payload.origin), textOf(payload.file), id);
    if (!row) return refusal('not_found');
    const removed = await own().registry.remove(row.origin, row.file, id);
    if (!removed.ok || !row.id || BUILTINS.has(row.id) || row.code === 'duplicate_id') return removed;
    const purged = await notes.purge(row.origin, row.id, id);
    return purged.ok ? removed : { ...removed, notesLeft: true };
  }

  async function importPreview(payload) {
    if (!showOpenDialog) return refusal('unavailable');
    const folder = payload.kind === 'folder';
    const picked = await showOpenDialog({ properties: folder ? ['openDirectory'] : ['openFile', 'multiSelections'],
      ...(folder ? {} : { filters: [{ name: 'Markdown', extensions: ['md'] }] }) });
    if (picked?.canceled || !picked?.filePaths?.length) return refusal('cancelled');
    importer = importer || createSpecialistImporter({ registry: own().registry });
    const answer = importer.preview(picked.filePaths, { folder });
    if (!answer.ok) return answer;
    return { ok: true, token: answer.token, items: answer.items.map((item) => ({ file: item.file, ok: item.ok, code: item.code || null, field: item.field || null,
      dropped: shown(item.dropped || []), definition: item.definition ? shown({ ...item.definition, instructions: undefined }) : null,
      instructions: item.definition ? showHidden(item.definition.instructions) : '' })) };
  }

  const NOTE_ACTIONS = {
    approve: (payload) => notes.approve(payload.id), delete: (payload) => notes.delete(payload.id),
    clear: (payload) => notes.clear(payload.namespace), relink: (payload) => notes.relink(payload.namespace, payload.target),
    // Kept for the version that is approved now, which the page does not have to know.
    keep: (payload) => {
      const space = payload.namespace || {};
      const row = own().registry.find(`${textOf(space.origin)}.${textOf(space.specialist_id)}`, textOf(space.project_id));
      return row && isApproved(row) ? notes.keep(space, row.sha256) : refusal('not_found');
    },
  };
  async function listNotes() {
    const answer = await notes.list();
    if (!answer.ok) return answer;
    // `changed`: a different version is approved now than the one that wrote the note. `gone`: there is none any more.
    const lists = new Map(); // one read of the folders per project, however many specialists have notes there
    const current = (row) => {
      if (!lists.has(row.project_id)) lists.set(row.project_id, own().registry.list(row.project_id));
      return lists.get(row.project_id)[row.origin]?.rows.find((entry) => entry.id === row.specialist_id) || null;
    };
    return { ok: true, truncated: answer.truncated === true, notes: (answer.memories || []).map((row) => {
      const now = current(row);
      return { id: row.id, text: showHidden(textOf(row.lesson_text)), status: row.status, updated_at: row.updated_at,
        namespace: { origin: row.origin, specialist_id: row.specialist_id, project_id: row.project_id, scope: row.scope },
        name: now?.definition ? shown(now.definition.name) : row.specialist_id, gone: !now,
        changed: Boolean(now) && isApproved(now) && now.sha256 !== row.definition_sha256 };
    }) };
  }

  return Object.freeze({
    'specialists.list': async (event, payload) => (own()?.enabled() ? guard(async (args) => view(args))(event, payload)
      : { ok: true, enabled: false, project: { state: 'none', rows: [] }, personal: { state: 'none', rows: [] }, builtin: { state: 'none', rows: [] } }),
    'specialists.review': guard(async (payload) => review(payload)),
    'specialists.choices': guard(async (payload) => ({ ok: true, tools: helperToolNames(), ...own().choices(own().authorityFor(projectId(payload))) })),
    'specialists.approve': change(approve),
    'specialists.setEnabled': change((payload) => (typeof payload.enabled === 'boolean'
      ? own().registry.setEnabled(textOf(payload.ref), projectId(payload), payload.enabled) : refusal('bad_request'))),
    'specialists.save': change((payload) => own().registry.save({ origin: textOf(payload.origin), projectId: projectId(payload), fields: payload.fields,
      instructions: payload.instructions, replaces: payload.replaces ? { file: textOf(payload.replaces.file), sha256: textOf(payload.replaces.sha256) } : null })),
    'specialists.remove': change(remove),
    'specialists.importPreview': guard(importPreview),
    'specialists.importSave': guard(async (payload) => {
      if (!importer) return refusal('expired');
      const saved = importer.save({ token: payload.token, picks: payload.picks, origin: textOf(payload.origin), projectId: projectId(payload) });
      return saved.ok ? { ...view(payload), results: saved.results } : saved;
    }),
    'specialists.notes': guard(listNotes),
    'specialists.noteAction': guard(async (payload) => {
      if (!Object.hasOwn(NOTE_ACTIONS, textOf(payload.action))) return refusal('bad_request');
      const answer = await NOTE_ACTIONS[payload.action](payload);
      if (answer.ok && answer.full) return refusal('full'); // a move that would not fit moves nothing
      return answer.ok ? { ...await listNotes(), changed: answer.changed } : answer;
    }),
  });
}

/** Registers the `specialists.*` invoke handlers. */
function registerSpecialistsIpc(ipcMain, deps, authorization) {
  registerIpcInvokeHandlers(ipcMain, createSpecialistHandlers(deps), authorization);
}

module.exports = { createSpecialistHandlers, registerSpecialistsIpc };
