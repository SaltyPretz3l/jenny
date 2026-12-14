/* renderer/features/renderer-instructions-sources.js - the data side of the Instructions dialog (row 206 wave 7, C36, UMD).

   What shapes Jenny's answers in this chat, as plain rows: agentj.md (or, with none, the AGENTS.md she reads instead), the BOOTSTRAP files the folder has, the personality,
   the workspace manifest and each skill in use. No DOM here. Files come from chatWorkspace.getInstructionFile (one read
   per file, in parallel), the personality from personality.getState, the manifest and skills (with their sizes) from the latest context
   preview, and an inline skill's source from skills.getState, which is read only when one needs it. A source that fails
   leaves its rows out; nothing here throws. Every text is the folder's or a model's: it is carried as data and drawn as text
   by the dialog. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.rendererInstructionsSources = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const FILES = Object.freeze(['agentj', 'agents_md', 'bootstrap_identity', 'bootstrap_soul', 'bootstrap_user']);
  const NAMES = Object.freeze({ agentj: 'agentj.md', agents_md: 'AGENTS.md', bootstrap_identity: 'BOOTSTRAP/IDENTITY.md', bootstrap_soul: 'BOOTSTRAP/SOUL.md', bootstrap_user: 'BOOTSTRAP/USER.md' });
  const SCOPES = Object.freeze(['bundled', 'user', 'project']);
  const AGENTJ_ITEM = 'workspace_instructions';
  const AGENTS_ITEM = 'workspace_instructions_fallback';
  const MANIFEST_ITEM = 'workspace_manifest';

  const estimate = (chars) => (Number.isFinite(chars) && chars >= 0 ? Math.ceil(chars / 4) : null);
  const tokensOf = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  const requestOf = (chat, extra) => ({ schema_version: 1, session_id: chat?.sessionId, ...extra });

  /* Bytes of the UTF-8 encoding: the 8192-byte limit of agentj.md and AGENTS.md counts them, not characters. */
  function utf8Bytes(text) {
    const value = String(text == null ? '' : text);
    let bytes = 0;
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length && (value.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { bytes += 4; i += 1; }
      else bytes += 3;
    }
    return bytes;
  }

  async function settle(call) {
    try { return await call(); } catch { return null; }
  }

  const canWrite = (deps) => typeof deps?.chatWorkspaceApi?.writeInstructionFile === 'function';

  async function readFile(deps, chat, file) {
    if (typeof deps?.chatWorkspaceApi?.getInstructionFile !== 'function') return null;
    const result = await settle(() => deps.chatWorkspaceApi.getInstructionFile(requestOf(chat, { file })));
    return result && typeof result === 'object' ? result : null;
  }

  /* One file row from a read (null when the file is not a row: missing BOOTSTRAP, an AGENTS.md that does not read, or a read that failed some other way). */
  function fileRow(file, read, itemTokens) {
    const name = NAMES[file];
    const base = { id: `file:${file}`, kind: 'file', group: 'folder', file, name, label: name, tokens: null, disabled: false, title: '', data: null };
    if (read?.ok === true && typeof read.text === 'string') {
      const tokens = (file === 'agentj' || file === 'agents_md') && tokensOf(itemTokens) !== null ? itemTokens : estimate(read.text.length);
      return { ...base, tokens, data: { text: read.text, truncated: read.truncated === true, size_bytes: read.size_bytes, max_bytes: read.max_bytes, modified_at: read.modified_at || '', fingerprint: read.fingerprint || null } };
    }
    if (file === 'agents_md') return null; // listed only when it reads: it is a fallback, not a file the folder must have
    if (read?.reason === 'file_refused') return { ...base, disabled: true, title: jt('chat.instructions.refused', 'Jenny cannot read this file.') };
    if (read?.reason === 'file_missing' && file === 'agentj') {
      return { ...base, label: jt('chat.instructions.noAgentj', 'No agentj.md in this folder'), missing: true, data: { text: '', truncated: false, size_bytes: 0, max_bytes: 8192, modified_at: '', fingerprint: null } };
    }
    return null;
  }

  /* The agentj.md row as a save left it: the new text, size, time and fingerprint, a normal row even if it was missing. */
  function withSavedText(row, text, written) {
    const { missing, ...rest } = row;
    void missing;
    return {
      ...rest, label: row.name, disabled: false, title: '', tokens: estimate(text.length),
      data: { text, truncated: false, size_bytes: written?.size_bytes, max_bytes: written?.max_bytes || row.data?.max_bytes, modified_at: written?.modified_at || '', fingerprint: written?.fingerprint || null },
    };
  }

  /* A fresh read of one file as a row (the dialog's Reload), or null when it cannot be read. */
  async function reloadFileRow(deps, chat, file) {
    return fileRow(file, await readFile(deps, chat, file), null);
  }

  async function writeAgentj(deps, chat, { text, fingerprint }) {
    if (!canWrite(deps)) return { ok: false, reason: 'unavailable' };
    const result = await settle(() => deps.chatWorkspaceApi.writeInstructionFile(requestOf(chat, { file: 'agentj', text, fingerprint: fingerprint || null })));
    return result && typeof result === 'object' ? result : { ok: false, reason: 'io_failed' };
  }

  function previewDetail(deps, chat) {
    try {
      const preview = deps?.contextPreview;
      return preview?.project?.(preview.latest?.(chat?.sessionId)?.data)?.detail || null;
    } catch { return null; }
  }

  const itemsOf = (detail, key) => (detail?.categories || []).find((category) => category.key === key)?.items || [];

  async function personalityRow(deps, chat) {
    const api = deps?.personalityApi;
    if (typeof api?.getState !== 'function') return null;
    const state = await settle(() => api.getState({ session_id: chat?.sessionId, project_id: chat?.projectId }));
    const file = state?.files?.personality;
    if (typeof file?.body !== 'string' || !file.body.trim()) return null;
    const chars = Number.isFinite(file.chars) ? file.chars : file.body.length;
    return { id: 'personality', kind: 'personality', group: 'jenny', name: 'personality', label: jt('chat.instructions.personality', "Jenny's personality"), tokens: estimate(chars), disabled: false, title: '', data: { body: file.body, chars } };
  }

  async function skillRows(deps, chat, items) {
    const prefixed = (id) => SCOPES.find((scope) => String(id).startsWith(`${scope}/`)) || '';
    let entries = null;
    if (items.some((item) => !prefixed(item.id)) && typeof deps?.skillsApi?.getState === 'function') {
      const state = await settle(() => deps.skillsApi.getState({ session_id: chat?.sessionId, project_id: chat?.projectId }));
      entries = Array.isArray(state?.entries) ? state.entries : [];
    }
    return items.map((item) => {
      const named = entries?.find((entry) => entry?.name === item.name);
      const source = prefixed(item.id) || (SCOPES.includes(named?.scope) ? named.scope : '');
      const name = item.name || String(item.id);
      return { id: `skill:${item.id}`, kind: 'skill', group: 'context', name, label: name, tokens: tokensOf(item.tokens), disabled: false, title: '', data: { source } };
    });
  }

  /* { folder: 'none' | 'present' | 'unknown', rows, count, note }: a row has a group ('folder', 'jenny' or 'context'); a chat
     without a folder has no file rows and carries its sentence as `note`, which is not a row. */
  async function loadInstructionSources(deps, chat) {
    const detail = previewDetail(deps, chat);
    const instructionItems = itemsOf(detail, 'instructions');
    const [reads, personality] = await Promise.all([
      Promise.all(FILES.map((file) => readFile(deps, chat, file))),
      personalityRow(deps, chat),
    ]);
    const agentjRead = reads[0];
    const rows = [];
    let folder = 'unknown';
    let note = '';
    if (agentjRead?.reason === 'no_workspace') {
      folder = 'none';
      note = jt('chat.instructions.noFolder', 'This chat has no folder, so it has no instruction files.');
    } else {
      if (agentjRead && (agentjRead.ok === true || ['file_missing', 'file_refused'].includes(agentjRead.reason))) folder = 'present';
      const itemTokens = { agentj: instructionItems.find((item) => item.id === AGENTJ_ITEM)?.tokens, agents_md: instructionItems.find((item) => item.id === AGENTS_ITEM)?.tokens };
      FILES.forEach((file, index) => {
        if (file === 'agents_md' && agentjRead?.reason !== 'file_missing') return; // Jenny reads AGENTS.md only when the folder has no agentj.md
        const row = fileRow(file, reads[index], itemTokens[file]);
        if (row) rows.push(row);
      });
    }
    if (personality) rows.push(personality);
    const manifest = instructionItems.find((item) => item.id === MANIFEST_ITEM);
    if (manifest) rows.push({ id: 'manifest', kind: 'manifest', group: 'context', name: 'manifest', label: jt('chat.instructions.manifest', 'Workspace manifest'), tokens: tokensOf(manifest.tokens), disabled: false, title: '', data: {} });
    rows.push(...await skillRows(deps, chat, itemsOf(detail, 'skills')));
    return { folder, rows, count: rows.length, note };
  }

  return Object.freeze({ loadInstructionSources, writeAgentj, canWrite, utf8Bytes, reloadFileRow, withSavedText, readFile });
});
