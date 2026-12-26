/* renderer/features/renderer-instructions-dialog.js - the Instructions dialog of the Chat page's Session column (row 206
   wave 7, C36; owner decisions D14 A and D18 B; UMD).

   What shapes Jenny's answers in this chat, as a two-pane dialog built on the shared master-detail primitive (reached through
   `dialogFactory`). The list and every row come from renderer-instructions-sources.js. A file, a BOOTSTRAP file and the
   personality show their text read-only; the workspace manifest and each skill show name, source and size only (D14 A). Only
   agentj.md is edited here (D18 B; AGENTS.md, which Jenny reads when the folder has no agentj.md, is read-only): the text becomes a field with Save and Cancel, and Esc with no change leaves the field. A
   changed draft is never dropped silently: every way out (the close button, Esc, a click outside, a link to Settings, Open in
   Workspace on another row) first shows one bar, `Unsaved changes in agentj.md`, with Save, Discard and Keep editing, and goes
   ahead after a Save that succeeds or a Discard. Another row keeps the draft and the agentj.md row reads `Unsaved`. A write
   that finds the file changed keeps the draft and offers Reload. Every text drawn here is a file's or a model's: it is set as text, never as markup. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('../inventory/action-button'), require('../inventory/text-field'));
    return;
  }
  root.rendererInstructionsDialog = factory(root.stringUtils, root.inventoryActionButton, root.inventoryTextField);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, actionButton, textField) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const esc = stringUtils.escapeHtml;
  const AGENTJ_ID = 'file:agentj';
  const AGENTS_ID = 'file:agents_md';
  const AGENTJ_MAX_BYTES = 8192;
  const SKILL_SOURCE = Object.freeze({
    bundled: () => jt('chat.instructions.sourceBundled', 'Bundled'),
    user: () => jt('chat.instructions.sourceYours', 'Yours'),
    project: () => jt('chat.instructions.sourceProject', 'This project'),
  });
  const REASONS = Object.freeze({
    file_changed: () => jt('chat.instructions.changed', 'agentj.md changed since you opened it.'),
    text_too_large: () => jt('chat.instructions.tooLarge', 'This is longer than Jenny reads (8 KB).'),
  });
  const GROUPS = Object.freeze([
    ['folder', () => jt('chat.instructions.groupFolder', 'Folder')],
    ['jenny', () => jt('chat.instructions.groupJenny', 'Jenny')],
    ['context', () => jt('chat.instructions.groupContext', 'Context and skills')],
  ]);
  const fine = (text) => `<p class="instr-detail-fine">${esc(text)}</p>`;
  const filteredNote = () => fine(jt('chat.instructions.filtered', 'Jenny reads a filtered copy: hidden characters, secrets and text that tries to give her orders are removed.'));
  const filteredShortNote = () => fine(jt('chat.instructions.filteredShort', 'Jenny reads a filtered copy of this text.'));

  /* "1.4 KB", "8 KB" in the page's language: one decimal under 10 KB (a non-empty text is never "0"; a text past the limit is
     rounded up so it never reads as the limit), whole numbers above. */
  function kbText(bytes, locale) {
    let n = bytes / 1024;
    if (n < 10) n = bytes > AGENTJ_MAX_BYTES ? Math.ceil(n * 10) / 10 : (bytes > 0 ? Math.max(0.1, Math.round(n * 10) / 10) : 0);
    let text;
    try { text = new Intl.NumberFormat(locale || 'en', { maximumFractionDigits: n < 10 ? 1 : 0 }).format(n); } catch { text = String(n); }
    return jt('chat.instructions.kb', '{n} KB', { n: text });
  }

  /* "4 days ago" from an ISO time, in the page's language; '' when the time is unknown. */
  function relativeTime(iso, nowMs, locale) {
    const then = Date.parse(iso);
    if (!Number.isFinite(then)) return '';
    const seconds = Math.round((nowMs - then) / 1000);
    if (seconds < 45) return jt('app.logs.justNow', 'just now');
    try {
      const format = new Intl.RelativeTimeFormat(locale || 'en', { numeric: 'always' });
      let value = seconds / 60;
      for (const [unit, limit] of [['minute', 60], ['hour', 24], ['day', 30], ['month', 12]]) {
        if (value < limit) return format.format(-Math.round(value), unit);
        value /= limit;
      }
      return format.format(-Math.round(value), 'year');
    } catch { return ''; }
  }

  function createInstructionsDialog(deps) {
    const { document: doc, sources, sourceDeps } = deps;
    let dialog = null, rows = [], byId = new Map(), selected = null, detailRef = null;
    let edit = null; // the agentj.md draft: { draft, base, fingerprint, note, conflict }; kept when another row is selected
    let seq = 0, saving = false, openNote = '', listNote = '';
    let leaving = null; // the way out that waits on the unsaved bar: a function that goes ahead
    let markedUnsaved = false; // what the agentj.md row last said
    let copyTimer = null; // the 1.4 s `Copied` on the Copy path link

    const chat = () => (typeof deps.getChat === 'function' ? deps.getChat() : null) || {};
    const nowMs = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
    const detailEl = () => detailRef || dialog?.detailEl?.() || null;
    const btn = (name, label, opts) => actionButton({ label, size: 'sm', className: 'instr-action', dataset: { 'instr-action': name }, ...opts });
    const tokensWord = (tokens) => {
      const size = tokens === null || tokens === undefined ? '' : deps.formatTokens(tokens);
      return size ? jt('chat.instructions.tokens', 'about {size} tokens', { size }) : '';
    };

    // ── Facts ──
    function pathOf(name) {
      const base = String(chat().displayPath || '').trim();
      if (!base) return '';
      const sep = base.includes('\\') ? '\\' : '/';
      return `${base.replace(/[\\/]+$/, '')}${sep}${name.split('/').join(sep)}`;
    }

    function metaOf(row) {
      const d = row.data || {};
      const parts = [];
      if (row.kind === 'file') {
        parts.push(row.file === 'agentj' || row.file === 'agents_md' ? jt('chat.instructions.kindWorkspace', 'Workspace instructions') : jt('chat.instructions.kindBootstrap', 'Workspace bootstrap'), tokensWord(row.tokens));
        const when = relativeTime(d.modified_at, nowMs(), doc.documentElement?.lang);
        if (when) parts.push(jt('chat.instructions.edited', 'edited {when}', { when }));
      } else if (row.kind === 'personality') parts.push(jt('chat.instructions.kindPersonality', 'Personality'), tokensWord(row.tokens));
      else if (row.kind === 'manifest') parts.push(jt('chat.instructions.manifestSource', 'Built by Jenny from this folder'), tokensWord(row.tokens));
      else if (row.kind === 'skill') parts.push(SKILL_SOURCE[d.source]?.() || '', tokensWord(row.tokens));
      return parts.filter(Boolean).join(' · ');
    }

    /* A file's full path on its own row, with Copy path; nothing while the folder's path is not known. */
    function pathRowHtml(row) {
      const path = row.kind === 'file' ? pathOf(row.name) : '';
      if (!path) return '';
      const link = actionButton({ plain: true, className: 'inv-md-dialog__link instr-copy', label: jt('chat.instructions.copyPath', 'Copy path'), dataset: { 'instr-action': 'copy-path' } });
      return `<div class="instr-path-row"><code class="instr-path" title="${esc(path)}">${esc(path)}</code>${link}<span class="sr-only" data-instr-copy-status aria-live="polite"></span></div>`;
    }

    function clearCopy() { if (copyTimer !== null) { clearTimeout(copyTimer); copyTimer = null; } }

    /* The clipboard write is the caller's (a test injects a fake); a failure changes nothing. A hidden polite status says Copied, so the link needs no live region of its own. */
    async function copyPath(row, el) {
      const link = el.querySelector('[data-instr-action="copy-path"]');
      const status = el.querySelector('[data-instr-copy-status]');
      const path = pathOf(row.name);
      if (!link || !path) return;
      const mine = seq;
      try { await (deps.copyText || ((text) => globalThis.navigator.clipboard.writeText(text)))(path); } catch { return; }
      if (mine !== seq || !link.isConnected) return;
      clearCopy();
      link.textContent = jt('chat.instructions.copied', 'Copied');
      if (status) status.textContent = link.textContent;
      copyTimer = setTimeout(() => {
        copyTimer = null;
        link.textContent = jt('chat.instructions.copyPath', 'Copy path');
        if (status) status.textContent = '';
      }, 1400);
    }

    const isEditing = (row) => Boolean(edit) && row?.id === AGENTJ_ID;
    const changed = () => Boolean(edit) && edit.draft !== edit.base;

    function editReason(row) {
      if (row.data?.truncated) return jt('chat.instructions.editLong', 'This file is longer than Jenny reads. Edit it in the Workspace editor.');
      if (row.file === 'agentj' && !sources.canWrite(sourceDeps)) return jt('chat.instructions.editUnavailable', 'Editing this file is not available here.');
      return '';
    }

    function saveState() {
      if (saving || !changed()) return { disabled: true, title: '' };
      if (sources.utf8Bytes(edit.draft) > AGENTJ_MAX_BYTES) return { disabled: true, title: REASONS.text_too_large() };
      return { disabled: false, title: '' };
    }

    // ── Markup ──
    function fileViewHtml(row) {
      const d = row.data;
      const actions = [];
      if (row.file === 'agentj') {
        const reason = editReason(row);
        actions.push(btn('edit', row.missing ? jt('chat.instructions.createAgentj', 'Create agentj.md') : jt('common.edit', 'Edit'), reason ? { disabled: true, title: reason, ariaDescription: reason } : {}));
      }
      if (!row.missing) actions.push(btn('open', jt('chat.instructions.openInWorkspace', 'Open in Workspace')));
      const missing = row.missing ? `<p class="instr-detail-note">${esc(jt('chat.instructions.noAgentjHere', 'No agentj.md in this folder.'))}</p>` : '';
      const fallback = row.file === 'agents_md' ? `<p class="instr-detail-note">${esc(jt('chat.instructions.agentsFallbackNote', 'Jenny reads this file because this folder has no agentj.md. Create agentj.md to replace it.'))}</p>` : '';
      const empty = !row.missing && !d.text ? fine(jt('chat.instructions.emptyFile', 'This file is empty.')) : '';
      const text = !row.missing && d.text ? `<pre class="instr-detail-text" data-instr-text tabindex="0" role="region" dir="auto" aria-label="${esc(row.name)}"></pre>` : '';
      const size = row.file === 'agentj' || row.file === 'agents_md' ? '8 KB' : '24 KB';
      const cut = d.truncated ? fine(jt('chat.instructions.truncated', 'Jenny reads only the first {size} of this file.', { size })) : '';
      const filter = row.missing ? '' : filteredNote();
      return `<div class="instr-detail-actions">${actions.join('')}</div><p class="instr-detail-note${openNote ? ' instr-detail-note--error' : ''}" data-instr-note role="status">${esc(openNote)}</p>${missing}${fallback}${text}${empty}${filter}${cut}`;
    }

    function editViewHtml() {
      const state = saveState();
      const field = textField({ id: 'instructionsAgentjField', label: jt('chat.instructions.fieldLabel', 'agentj.md'), multiline: true, rows: 16, spellcheck: false, value: edit.draft, className: 'instr-edit-field' });
      const reload = edit.conflict ? btn('reload', jt('chat.instructions.reload', 'Reload')) : '';
      const noteRow = edit.note || edit.conflict ? '' : ' hidden';
      const saveBtn = btn('save', jt('common.save', 'Save'), { variant: 'primary', disabled: state.disabled, title: state.title });
      const tooLarge = '<span class="instr-save-reason" id="instructionsTooLarge" data-instr-too-large hidden></span>';
      const top = leaving
        ? `<div class="instr-unsaved" role="group" aria-labelledby="instructionsUnsavedText"><p class="instr-unsaved-text" id="instructionsUnsavedText" role="status">${esc(jt('chat.instructions.unsavedBar', 'Unsaved changes in agentj.md'))}</p>`
          + `${saveBtn}${btn('discard', jt('chat.instructions.discard', 'Discard'), { disabled: saving })}${btn('keep', jt('chat.instructions.keepEditing', 'Keep editing'), { disabled: saving })}${tooLarge}</div>`
        : `<div class="instr-detail-actions">${saveBtn}${btn('cancel', jt('common.cancel', 'Cancel'))}${tooLarge}</div>`;
      return top
        + `${field}<p class="instr-meter" data-instr-meter aria-live="off"></p>`
        + `<div class="instr-note-row"${noteRow}><p class="instr-detail-note instr-detail-note--error" data-instr-note role="status">${esc(edit.note)}</p>${reload}</div>`;
    }

    function bodyHtml(row) {
      if (row.kind === 'file') return isEditing(row) ? editViewHtml() : fileViewHtml(row);
      if (row.kind === 'personality') {
        return `<div class="instr-detail-actions">${btn('settings-personality', jt('chat.instructions.editInSettings', 'Edit in Settings'))}</div>`
          + `<pre class="instr-detail-text instr-detail-text--prose" data-instr-text tabindex="0" role="region" dir="auto" aria-label="${esc(row.label)}"></pre>`
          + filteredShortNote();
      }
      if (row.kind === 'skill') return fine(jt('chat.instructions.skillAbout', 'A skill this chat is using. Its instructions are part of what Jenny reads.')) + `<div class="instr-detail-actions">${btn('settings-skills', jt('chat.instructions.openSkills', 'Open Settings › Skills'))}</div>`;
      if (row.kind === 'manifest') return fine(jt('chat.instructions.manifestAbout', 'A short map of this folder that Jenny builds, so she knows what is here.'));
      return '';
    }

    // ── Detail pane ──
    function render(focus) {
      const el = detailEl();
      if (!el) return;
      const row = byId.get(selected);
      clearCopy();
      if (!row) { el.replaceChildren(); return; }
      const heading = row.kind === 'file' ? row.name : row.label;
      el.innerHTML = `<div class="instr-detail"><h3 class="instr-detail-heading">${esc(heading)}</h3><p class="instr-detail-meta">${esc(metaOf(row))}</p>${pathRowHtml(row)}${bodyHtml(row)}</div>`;
      const block = el.querySelector('[data-instr-text]');
      if (block) block.textContent = row.kind === 'personality' ? row.data.body : row.data.text;
      bind(el, row, focus);
    }

    function bind(el, row, focus) {
      const on = (name, fn) => el.querySelector(`[data-instr-action="${name}"]`)?.addEventListener('click', fn);
      on('edit', () => startEdit(row));
      on('open', () => openInWorkspace(row));
      on('copy-path', () => copyPath(row, el));
      on('save', save);
      on('cancel', () => { if (saving) return; edit = null; markUnsaved(); render(); el.querySelector('[data-instr-action="edit"]')?.focus(); }); // a save in flight finishes first
      on('reload', reload);
      on('discard', () => { if (saving) return; const go = leaving; edit = null; leaving = null; markUnsaved(); render(); go?.(); });
      on('keep', () => { leaving = null; render(true); });
      on('settings-personality', () => leaveFor('personality'));
      on('settings-skills', () => leaveFor('skills'));
      const field = el.querySelector('textarea');
      if (!field) return;
      field.addEventListener('input', () => { edit.draft = field.value; syncEdit(el); markUnsaved(); });
      field.addEventListener('keydown', (event) => { // Ctrl+S or Cmd+S is Save here, and never the app shell's
        if (!(event.ctrlKey || event.metaKey) || event.altKey || String(event.key).toLowerCase() !== 's') return;
        event.preventDefault();
        save();
      });
      syncEdit(el);
      if (focus) field.focus();
    }

    /* What the draft changes around the field: Save, the too-long reason beside it and the byte meter. The field stays. */
    function syncEdit(el) {
      const state = saveState();
      const bytes = sources.utf8Bytes(edit.draft);
      const over = bytes > AGENTJ_MAX_BYTES;
      const saveBtn = el.querySelector('[data-instr-action="save"]');
      const reason = el.querySelector('[data-instr-too-large]');
      const meter = el.querySelector('[data-instr-meter]');
      if (saveBtn) {
        saveBtn.disabled = state.disabled;
        if (state.title) { saveBtn.title = state.title; saveBtn.setAttribute('aria-description', state.title); } else { saveBtn.removeAttribute('title'); saveBtn.removeAttribute('aria-description'); }
        if (over && reason) saveBtn.setAttribute('aria-describedby', reason.id); else saveBtn.removeAttribute('aria-describedby');
      }
      if (reason) { reason.hidden = !over; reason.textContent = over ? REASONS.text_too_large() : ''; }
      if (meter) {
        const locale = doc.documentElement?.lang;
        meter.textContent = jt('chat.instructions.bytes', '{used} / {max}', { used: kbText(bytes, locale), max: kbText(AGENTJ_MAX_BYTES, locale) });
        meter.classList.toggle('instr-meter--over', over);
      }
    }

    /* Every way out goes through here. With a changed draft it waits on the unsaved bar, shown with the field. */
    function leave(go) {
      if (!changed()) { go(); return; }
      leaving = go;
      if (saving) return; // the save in flight answers: it goes ahead, or shows the bar with why it failed
      if (selected !== AGENTJ_ID && dialog?.select?.(AGENTJ_ID)) selected = AGENTJ_ID; // select() draws through onSelect
      render();
      const el = detailEl();
      (el?.querySelector('[data-instr-action="save"]:not(:disabled)') || el?.querySelector('[data-instr-action="keep"]'))?.focus();
    }

    /* The agentj.md row says `Unsaved` while its draft differs from the file; the list is drawn again only when that flips. */
    function markUnsaved() {
      if (changed() === markedUnsaved) return;
      markedUnsaved = changed();
      refreshList();
    }

    function leaveFor(sectionId) {
      leave(() => { dialog?.close(); deps.openSettings(sectionId); });
    }

    function openInWorkspace(row) {
      leave(() => {
        if (deps.openFileInWorkspace(row.name)) { dialog?.close(); return; }
        if (selected !== row.id && dialog?.select?.(row.id)) selected = row.id; // select() clears the note, so it goes first
        openNote = jt('chat.instructions.openFailed', 'Could not open this file in the Workspace.');
        render();
        openNote = '';
      });
    }

    // ── Editing agentj.md ──
    function startEdit(row) {
      if (editReason(row)) return;
      const text = row.missing ? '' : row.data.text;
      edit = { draft: text, base: text, fingerprint: row.data.fingerprint || null, note: '', conflict: false };
      render(true);
    }

    function replaceRow(next) {
      rows = rows.map((row) => (row.id === next.id ? next : row));
      byId = new Map(rows.map((row) => [row.id, row]));
    }

    async function save() {
      if (!edit || saveState().disabled) return;
      const mine = seq;
      const text = edit.draft;
      saving = true;
      edit.note = '';
      edit.conflict = false;
      for (const name of ['save', 'cancel', 'discard', 'keep']) detailEl()?.querySelector(`[data-instr-action="${name}"]`)?.setAttribute('disabled', '');
      detailEl()?.querySelector('textarea')?.setAttribute('readonly', ''); // nothing typed during the save can be lost
      const result = await sources.writeAgentj(sourceDeps, chat(), { text, fingerprint: edit.fingerprint });
      saving = false;
      if (mine !== seq || !edit) return;
      if (result?.ok === true) {
        replaceRow(sources.withSavedText(byId.get(AGENTJ_ID), text, result));
        if (byId.has(AGENTS_ID)) { rows = rows.filter((row) => row.id !== AGENTS_ID); byId = new Map(rows.map((row) => [row.id, row])); } // agentj.md exists now: Jenny stops reading AGENTS.md
        const go = leaving;
        edit = null;
        leaving = null;
        markedUnsaved = false;
        refreshList();
        render();
        if (go) go(); else detailEl()?.querySelector('[data-instr-action="edit"]')?.focus();
        return;
      }
      if (leaving && selected !== AGENTJ_ID && dialog?.select?.(AGENTJ_ID)) selected = AGENTJ_ID; // the bar says why, with the field
      edit.note = REASONS[result?.reason]?.() || jt('chat.instructions.saveFailed', 'Could not save agentj.md.');
      edit.conflict = result?.reason === 'file_changed';
      render(true);
    }

    async function reload() {
      const mine = seq;
      const fresh = await sources.reloadFileRow(sourceDeps, chat(), 'agentj');
      if (mine !== seq || !edit) return;
      if (!fresh || fresh.disabled) {
        edit.note = jt('chat.instructions.reloadFailed', 'Could not reload agentj.md.');
        render(true);
        return;
      }
      replaceRow(fresh);
      leaving = null;
      if (fresh.data.truncated) edit = null;
      else Object.assign(edit, { draft: fresh.data.text, base: fresh.data.text, fingerprint: fresh.data.fingerprint || null, note: '', conflict: false });
      markedUnsaved = false;
      refreshList();
      render(true);
    }

    // ── List ──
    function listModel() {
      const metaFor = (row) => (row.id === AGENTJ_ID && changed() ? jt('chat.instructions.unsaved', 'Unsaved') : tokensWord(row.tokens));
      const item = (row) => ({ id: row.id, label: row.label, meta: metaFor(row), disabled: row.disabled, title: row.title || '', ...(row.missing ? { className: 'instr-row-missing' } : {}) });
      const groups = GROUPS
        .map(([id, label]) => ({ id, label: label(), items: rows.filter((row) => row.group === id).map(item) }))
        .filter((group) => group.items.length);
      // One message for an empty list: the no-folder sentence says it all, so the empty text stays out beside it.
      return { groups, listNote, emptyText: listNote ? '' : jt('chat.instructions.nothing', 'Nothing to show here.'), selectedId: selected };
    }

    function refreshList() {
      if (!dialog?.isOpen?.()) return;
      dialog.setList(listModel());
    }

    function renderFooter() {
      const footer = dialog?.footerEl?.();
      if (!footer) return;
      footer.innerHTML = `<div class="inv-md-dialog__footer-status">${esc(jt('chat.instructions.footer', 'Jenny reads these before every reply.'))}</div>`
        + `<div class="inv-md-dialog__footer-actions">${actionButton({ plain: true, className: 'inv-md-dialog__link', label: jt('chat.instructions.settingsLink', 'Context settings'), dataset: { 'instr-action': 'change-settings' } })}</div>`;
      footer.querySelector('[data-instr-action="change-settings"]')?.addEventListener('click', () => leaveFor('context'));
    }

    async function load(mine) {
      const result = await sources.loadInstructionSources(sourceDeps, chat());
      if (mine !== seq || !dialog?.isOpen?.()) return;
      rows = result.rows;
      listNote = result.note || '';
      byId = new Map(rows.map((row) => [row.id, row]));
      selected = rows.find((row) => !row.disabled)?.id || null;
      refreshList();
      render();
    }

    function reset() {
      rows = [];
      byId = new Map();
      selected = null;
      edit = null;
      saving = false;
      openNote = '';
      listNote = '';
      detailRef = null;
      leaving = null;
      markedUnsaved = false;
      clearCopy();
    }

    function onSelect(id, el) {
      selected = id;
      if (el) detailRef = el;
      openNote = '';
      if (id !== AGENTJ_ID) leaving = null; // picking another row answers the bar: the draft is kept and nothing leaves
      render();
    }

    /* The close button, Esc and an outside click. A changed draft asks through the unsaved bar (Esc on the bar is Keep
       editing); Esc in an unchanged field is a step back to the text; anything else closes. */
    function beforeClose(reason) {
      if (!edit) return true;
      if (changed()) {
        if (leaving && reason === 'escape') { leaving = null; render(true); return false; }
        leave(() => dialog?.close());
        return false;
      }
      if (reason === 'escape' && isEditing(byId.get(selected))) {
        edit = null;
        render();
        detailEl()?.querySelector('[data-instr-action="edit"]')?.focus();
        return false;
      }
      return true;
    }

    /* The folder's path arrives after the dialog is up: only the meta line and the path row are drawn again, so a field in use is not touched. */
    function refreshMeta() {
      const row = byId.get(selected);
      const el = detailEl();
      const meta = el?.querySelector('.instr-detail-meta');
      if (!row || !meta) return;
      meta.textContent = metaOf(row);
      const html = pathRowHtml(row);
      const old = el.querySelector('.instr-path-row');
      if ((old?.querySelector('.instr-path')?.textContent || '') === (row.kind === 'file' ? pathOf(row.name) : '')) return; // nothing new to show
      clearCopy();
      old?.remove();
      if (!html) return;
      meta.insertAdjacentHTML('afterend', html);
      el.querySelector('[data-instr-action="copy-path"]')?.addEventListener('click', () => copyPath(row, el));
    }

    function open({ opener, fallbackFocusTo, onClose, whenChat, switcher, instant, initialFocus } = {}) {
      if (dialog?.isOpen?.()) return true;
      dialog = dialog || deps.dialogFactory({ document: doc });
      reset();
      seq += 1;
      const mine = seq;
      const opened = dialog.open({
        title: jt('sessionRail.scope.instructions', 'Instructions'),
        subtitle: jt('chat.instructions.subtitle', "What shapes Jenny's answers in this chat"),
        closeLabel: jt('common.close', 'Close'),
        listLabel: jt('sessionRail.scope.instructions', 'Instructions'),
        fallbackFocusTo: fallbackFocusTo || opener || null,
        onSelect,
        beforeClose,
        // The header switcher leaves through the unsaved bar like every other way out; onSwitch opens the other dialog.
        ...(switcher ? { switcher: { label: switcher.label, options: switcher.options, value: 'instructions', onChange: (value) => { if (value !== 'instructions' && typeof switcher.onSwitch === 'function') leave(() => switcher.onSwitch(value)); } } } : {}),
        ...(instant === undefined ? {} : { instant }),
        ...(initialFocus === undefined ? {} : { initialFocus }),
        onClose: () => {
          seq += 1;
          reset();
          // The opener reads its count again (a save may have created agentj.md).
          if (typeof onClose === 'function') { try { onClose(); } catch { /* the caller's own */ } }
        },
      });
      if (opened === false) return false;
      renderFooter();
      dialog.setList({ groups: [], emptyText: jt('common.loading', 'Loading…'), selectedId: null });
      load(mine);
      Promise.resolve(whenChat).catch(() => null).then(() => { if (mine === seq) refreshMeta(); });
      return true;
    }

    /* The number of rows the Session column's Instructions row shows, or null when nothing could be read. */
    async function count(forChat) {
      const result = await sources.loadInstructionSources(sourceDeps, forChat || chat());
      return result.folder === 'unknown' && !result.rows.length ? null : result.count;
    }

    return {
      open, count,
      close() { dialog?.close?.(); },
      isOpen: () => Boolean(dialog?.isOpen?.()),
      destroy() { seq += 1; dialog?.destroy?.(); dialog = null; reset(); },
    };
  }

  return Object.freeze({ createInstructionsDialog });
});
