'use strict';

// Row 257 Wave 5 (D9, D19): which specialists exist, which ones the owner approved, and which one a name means.
//
// Approval is for bytes. It lives in the project trust store (row 244's, so Forget trust clears it) under the real
// folder it was given for, and names the project. Every question reads the file again, so an edit made a moment ago is
// already not approved. Only the list a turn offers Jenny (`list(id, { quick: true })`) keeps the parsed files that did
// not change on disk; what she picks from it is read again. Order: built-in, approved project file, personal file.
//
// Hooks (Wave 6) run programs, so an approval of a definition with hooks is also for the bytes of every file they list,
// kept as `hook_files` (path -> hash). A script that changed since makes the specialist `changed`, as its own text
// does, and an approval from before hooks could run is not one for them. The paths are relative to the project for a
// project file and to `<userData>/agents` for a personal one. The scripts are read for the one specialist a question is
// about; a list keeps their hashes while the files' stamps stand.

const fs = require('node:fs');
const path = require('node:path');

const { stableJson } = require('../session-runtime/contracts');
const { BUILTINS } = require('./specialist-builtins');
const { ID_RE, normalizeDefinition, parseDefinition, parseRef, refOf, serializeDefinition, sha256: digestOf } = require('./specialist-definition');
const { listFolder, openFolder, pathOf, writeFile } = require('./specialist-files');
const { showHidden } = require('../workspace-project-hooks');

const SECTION = 'specialists';
// The approved text is kept so a changed file can be compared with it; a longer one is approved without a copy.
const MAX_KEPT_TEXT = 16 * 1024;
const MAX_KEPT_HASHES = 512;

const refusal = (code, extra = {}) => ({ ok: false, code, ...extra });
const codeOf = (error) => (typeof error?.code === 'string' && /^[a-z][a-z0-9_]{0,40}$/u.test(error.code) ? error.code : 'write_failed');

/**
 * @param {object} deps
 * @param {() => (object|null)} deps.getTrust the project trust store
 * @param {() => string} deps.personalFolder `<userData>/agents`, which need not exist
 * @param {(projectId: string) => ({ project_id: string, root_path: string }|null)} deps.projectOf throws or null when unknown
 * @param {(target: string) => Promise<void>} deps.discardFile moves a file to the recycle bin
 */
function createSpecialistRegistry({ getTrust, personalFolder, projectOf, discardFile, logger = () => {}, now = Date.now }) {
  const log = (event, fields) => { try { logger('INFO', event, fields); } catch (_error) { /* never breaks a decision */ } };

  function projectFor(projectId) {
    if (typeof projectId !== 'string' || !projectId) return null;
    try {
      const project = projectOf(projectId);
      return project?.root_path ? { id: projectId, root: project.root_path } : null;
    } catch (_error) { return null; }
  }
  // Where one origin's files and approvals are: a built-in's switch sits with the personal ones.
  function placeOf(origin, projectId) {
    if (origin !== 'project') return { files: { kind: 'personal', folder: personalFolder() }, trustRoot: personalFolder(), projectId: '' };
    const project = projectFor(projectId);
    return project ? { files: { kind: 'project', root: project.root }, trustRoot: project.root, projectId: project.id } : null;
  }
  const keyOf = (origin, id, place) => (origin === 'project' ? `${place.projectId}:${id}` : refOf(origin, id));
  const entriesOf = (place) => getTrust()?.readSection(place.trustRoot, SECTION) || {};
  function entryOf(origin, id, place, entries = entriesOf(place)) {
    const key = keyOf(origin, id, place);
    return Object.hasOwn(entries, key) && entries[key] && typeof entries[key] === 'object' ? entries[key] : null;
  }
  function saveEntry(origin, id, place, change) {
    const trust = getTrust();
    if (!trust) return refusal('unavailable');
    try { if (origin !== 'project') openFolder(place.files, { create: true }); } catch (error) { return refusal(codeOf(error)); }
    return trust.updateSection(place.trustRoot, SECTION, (map) => {
      const key = keyOf(origin, id, place);
      const next = change(Object.hasOwn(map, key) ? map[key] : null);
      if (next) map[key] = next; else delete map[key];
    });
  }

  const hashNow = (root, name) => getTrust()?.hashFileSync(root, name).sha256 || '';
  const hashes = new Map(); // full path -> { stamp, sha256 }, for lists only
  function hashKept(root, name) {
    const target = path.resolve(root, name);
    let stamp;
    try { const stat = fs.statSync(target, { bigint: true }); stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`; } catch (_error) { return ''; }
    if (hashes.get(target)?.stamp !== stamp) {
      if (hashes.size >= MAX_KEPT_HASHES) hashes.clear();
      hashes.set(target, { stamp, sha256: hashNow(root, name) });
    }
    return hashes.get(target).sha256;
  }
  // The files its hooks list, as they are now: path -> hash, with '' for one that cannot be read. Null without hooks.
  function hookFilesOf(row, place, hash) {
    if (!row.ok || !row.definition.hooks.length) return null;
    const names = [...new Set(row.definition.hooks.flatMap((hook) => hook.files))].sort();
    return Object.fromEntries(names.map((name) => [name, hash(place.trustRoot, name)]));
  }
  const sameFiles = (kept, now) => !now || (Boolean(kept) && stableJson(kept) === stableJson(now));
  const readable = (files) => !files || Object.values(files).every(Boolean);
  // What the owner is shown and approves: the file, and with hooks also every script they list.
  const versionOf = (sha256, files) => (files ? digestOf(Buffer.from(JSON.stringify([sha256, Object.entries(files)]), 'utf8')) : sha256);
  function statusOf(row, entry, hookFiles) {
    if (!row.ok) return 'unusable';
    if (BUILTINS.has(row.definition.id)) return 'reserved';
    if (!entry?.sha256) return 'new';
    if (entry.sha256 !== row.sha256 || !readable(hookFiles) || !sameFiles(entry.hook_files, hookFiles)) return 'changed';
    return entry.enabled === false ? 'off' : 'ready';
  }
  const builtinRow = ({ definition, sha256 }) => {
    const place = placeOf('builtin');
    return { origin: 'builtin', id: definition.id, ref: refOf('builtin', definition.id), file: null, definition, sha256,
      code: null, field: null, status: entryOf('builtin', definition.id, place)?.enabled === false ? 'off' : 'ready' };
  };
  const seen = new Map();
  // `only` is the id a question is about: its scripts are read now, and no other's.
  function filesOf(origin, projectId, { quick = false, only = null } = {}) {
    const place = placeOf(origin, projectId);
    if (!place) return { state: 'none', rows: [] };
    const listed = listFolder(place.files, quick ? seen : null);
    const entries = listed.files.length ? entriesOf(place) : {};
    return { state: listed.state, rows: listed.files.map((row) => {
      const id = row.ok ? row.definition.id : row.id || '';
      const entry = id ? entryOf(origin, id, place, entries) : null;
      // In a list the scripts matter only where the file itself is the approved one: anything else is new or changed.
      const hashed = only === null ? Boolean(entry?.sha256) && entry.sha256 === row.sha256 : only === id;
      const hookFiles = hashed ? hookFilesOf(row, place, only === null ? hashKept : hashNow) : null;
      return { origin, id, ref: id ? refOf(origin, id) : '', file: row.file, definition: row.ok ? row.definition : null,
        sha256: row.sha256 || '', text: row.text || '', code: row.ok ? null : row.code, field: row.field || null,
        hookFiles, version: versionOf(row.sha256 || '', hookFiles), status: statusOf(row, entry, hookFiles) };
    }) };
  }

  // A project file has its bare name once it was approved. Edited since, it still does: it is refused, not skipped.
  const ownsName = (row) => ['ready', 'changed'].includes(row.status);

  /** Every specialist this project sees, by source, each with its status and whether its bare name means it. */
  function list(projectId = '', { quick = false } = {}) {
    const project = filesOf('project', projectId, { quick });
    const personal = filesOf('personal', '', { quick });
    const builtin = { state: 'ok', rows: [...BUILTINS.values()].map(builtinRow) };
    const first = new Set(project.rows.filter(ownsName).map((row) => row.id));
    const applies = (row) => row.status === 'ready' && !(row.origin === 'personal' && first.has(row.id));
    const named = (rows) => rows.map((row) => ({ ...row, applies: applies(row),
      shadowed: row.origin === 'personal' && row.status === 'ready' && first.has(row.id) }));
    return { project: { ...project, rows: named(project.rows) }, personal: { ...personal, rows: named(personal.rows) },
      builtin: { ...builtin, rows: named(builtin.rows) } };
  }

  function find(ref, projectId) {
    const parsed = parseRef(ref);
    if (!parsed) return null;
    if (parsed.origin === 'builtin') return BUILTINS.has(parsed.id) ? builtinRow(BUILTINS.get(parsed.id)) : null;
    return filesOf(parsed.origin, projectId, { only: parsed.id }).rows.find((row) => row.id === parsed.id) || null;
  }

  // A bare name in the documented order.
  function refForName(name, projectId) {
    if (BUILTINS.has(name)) return refOf('builtin', name);
    const own = filesOf('project', projectId).rows.find((row) => row.id === name && ownsName(row));
    return refOf(own ? 'project' : 'personal', name);
  }

  /**
   * The approved definition in the bytes on disk now, for a launch. `pick` is a full ref or a bare id.
   * @returns {{ ok: true, ref, origin, id, sha256, definition } | { ok: false, code: string }}
   */
  function resolve(pick, projectId = '') {
    const ref = typeof pick === 'string' && ID_RE.test(pick) ? refForName(pick, projectId) : pick;
    const row = find(ref, projectId);
    if (!row) return refusal('not_found');
    if (row.status !== 'ready') return refusal({ new: 'not_approved', changed: 'changed', off: 'off' }[row.status] || 'unusable');
    return { ok: true, ref: row.ref, origin: row.origin, id: row.id, sha256: row.sha256, definition: row.definition,
      hookFiles: row.hookFiles || null };
  }

  /** Whether the owner still has it on. A running helper asks this before each call; an edited file changes nothing here. */
  function isOn(ref, projectId = '') {
    const parsed = parseRef(ref);
    const place = parsed && placeOf(parsed.origin, projectId);
    if (!place) return false;
    const entry = entryOf(parsed.origin, parsed.id, place);
    return parsed.origin === 'builtin' ? BUILTINS.has(parsed.id) && entry?.enabled !== false
      : Boolean(entry?.sha256) && entry.enabled !== false;
  }

  /** The file as it is now beside the version last approved, for the owner to read before approving. */
  function review(ref, projectId = '') {
    const row = find(ref, projectId);
    if (!row) return refusal('not_found');
    if (!row.definition) return refusal(row.code || 'unusable', { field: row.field });
    const entry = row.origin === 'builtin' ? null : entryOf(row.origin, row.id, placeOf(row.origin, projectId));
    const kept = typeof entry?.text === 'string' ? parseDefinition(Buffer.from(entry.text, 'utf8'), { fallbackId: row.id }) : null;
    const twin = row.origin === 'project' ? find(refOf('personal', row.id), projectId) : null;
    const changedScripts = entry?.sha256 ? Object.keys(row.hookFiles || {}).filter((name) => entry.hook_files?.[name] !== row.hookFiles[name]) : [];
    return { ok: true, row, before: kept?.ok ? kept.definition : null, approvedBefore: Boolean(entry?.sha256), changedScripts, shadows: twin?.status === 'ready' ? twin.ref : null };
  }

  const approved = (sha256, text, enabled = true, hookFiles = null) => ({ sha256, enabled, at: now(),
    ...(hookFiles ? { hook_files: hookFiles } : {}),
    ...(Buffer.byteLength(text || '', 'utf8') <= MAX_KEPT_TEXT ? { text } : {}) });

  /** Approves exactly the version the owner was shown: a file, or a script of its hooks, that changed since is refused. */
  function approve(ref, projectId, version) {
    const row = find(ref, projectId);
    if (!row || row.origin === 'builtin') return refusal('not_found');
    if (!row.definition || row.status === 'reserved') return refusal('unusable');
    if (typeof version !== 'string' || version !== row.version) return refusal('changed');
    if (!readable(row.hookFiles)) return refusal('hook_file');
    const saved = saveEntry(row.origin, row.id, placeOf(row.origin, projectId), () => approved(row.sha256, row.text, true, row.hookFiles));
    if (saved.ok) log('specialist.approved', { origin: row.origin });
    return saved;
  }

  function setEnabled(ref, projectId, enabled) {
    const parsed = parseRef(ref);
    const place = parsed && placeOf(parsed.origin, projectId);
    if (!place) return refusal('not_found');
    const entry = entryOf(parsed.origin, parsed.id, place);
    if (parsed.origin !== 'builtin' && !entry?.sha256) return refusal('not_approved');
    const saved = saveEntry(parsed.origin, parsed.id, place, (current) => (parsed.origin === 'builtin'
      ? (enabled ? null : { enabled: false, at: now() }) : { ...current, enabled }));
    if (saved.ok) log('specialist.switched', { origin: parsed.origin, enabled });
    return saved;
  }

  /**
   * Writes a definition from the editor or the importer. `replaces` names the version being edited. Saved in the
   * editor it is approved, for exactly the bytes written, when the owner has seen all of it: a version nobody approved
   * yet, text with characters a page does not show, or new hooks (the editor only keeps them as they are) still has to
   * be reviewed. An import is not (`approve: false`).
   */
  function save({ origin, projectId = '', fields, instructions, replaces = null, approve: approving = true }) {
    const place = ['project', 'personal'].includes(origin) ? placeOf(origin, projectId) : null;
    if (!place) return refusal('not_found');
    const parsed = normalizeDefinition(fields, instructions);
    if (!parsed.ok) return parsed;
    const { definition } = parsed;
    if (BUILTINS.has(definition.id)) return refusal('reserved', { field: 'id' });
    const rows = filesOf(origin, projectId).rows;
    const old = replaces ? rows.find((row) => row.file === replaces.file) : null;
    if (replaces && !old) return refusal('missing');
    if (rows.some((row) => row.id === definition.id && row !== old)) return refusal('duplicate_id', { field: 'id' });
    const text = serializeDefinition(definition);
    const sameHooks = JSON.stringify(definition.hooks) === JSON.stringify(old?.definition?.hooks || []);
    const seen = approving && (!old || ['ready', 'off'].includes(old.status)) && sameHooks && showHidden(text) === text;
    let written;
    try { written = writeFile(place.files, old?.file || `${definition.id}.md`, text, replaces?.sha256 || ''); }
    catch (error) { return refusal(codeOf(error)); }
    if (!written.ok || written.sha256 !== digestOf(Buffer.from(text, 'utf8'))) return refusal('write_failed');
    if (old?.id && old.id !== definition.id) saveEntry(origin, old.id, place, () => null);
    if (seen) {
      const kept = saveEntry(origin, definition.id, place, (entry) => approved(written.sha256, written.text, entry?.enabled !== false, old?.hookFiles));
      if (!kept.ok) return kept;
    }
    log('specialist.saved', { origin, approved: seen });
    return { ok: true, ref: refOf(origin, definition.id), sha256: written.sha256, approved: seen };
  }

  /** One listed file by its name, which also reaches a file with a mistake or one of two that share a short name. */
  const findFile = (origin, file, projectId = '') => (['project', 'personal'].includes(origin)
    ? filesOf(origin, projectId).rows.find((row) => row.file === file) || null : null);

  /** Moves the file to the recycle bin and forgets its approval, unless another file has the short name. Its notes are the caller's to remove. */
  async function remove(origin, file, projectId = '') {
    const row = findFile(origin, file, projectId);
    if (!row) return refusal('not_found');
    const place = placeOf(row.origin, projectId);
    try { await discardFile(pathOf(place.files, row.file)); } catch (error) { return refusal(codeOf(error)); }
    if (row.id && row.code !== 'duplicate_id') saveEntry(row.origin, row.id, place, () => null);
    log('specialist.removed', { origin: row.origin });
    return { ok: true };
  }

  /** The folder a specialist's hook files are relative to, or ''. */
  const hooksRoot = (ref, projectId = '') => placeOf(parseRef(ref)?.origin || '', projectId)?.trustRoot || '';

  return Object.freeze({ approve, find, findFile, hooksRoot, isOn, list, remove, resolve, review, save, setEnabled });
}

module.exports = { createSpecialistRegistry };
