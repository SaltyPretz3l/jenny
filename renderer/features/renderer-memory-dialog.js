/* renderer/features/renderer-memory-dialog.js - the Memory dialog in Chat (row 206 wave 7, C35, owner decision D13 A, UMD).

   Opened from the Session column's Memory row on the shared two-pane dialog (inventoryMasterDetailDialog, injected as
   `dialogFactory`). The list holds only what applies to this chat: `Everywhere`, `Project: {name}` and `This chat only`.
   The detail reads one memory and offers `Edit` (closes the dialog and opens it in Settings › Memory) and `Forget`
   (the app's word: it can be undone, `Forgotten. Undo` sits in the dialog's footer and never in a toast, which the
   dialog would cover). The detail names a memory by its title only when the title says something the text does not,
   then one quiet facts line (kind, scope, day) with up to two small tags, the text, and the actions (Forget set apart).
   The frame filters the list: each row carries `searchText`, this module draws no filter.
   Nothing is edited or erased for good here. The memory text is another party's text: it is drawn
   escaped and with `white-space: pre-wrap`, never logged. A list read that comes back after the dialog closed, or after a
   newer read started, is dropped. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('../inventory/action-button'), require('../inventory/badge'), require('./renderer-memory-shared-utils'), require('./renderer-memory-page-view-utils'));
    return;
  }
  root.rendererMemoryDialog = factory(root.stringUtils, root.inventoryActionButton, root.inventoryBadge, root.rendererMemorySharedUtils, root.rendererMemoryPageViewUtils);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (stringUtils, actionButton, badge, sharedUtils, pageView) {
  'use strict';
  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const esc = stringUtils.escapeHtml;
  const GENERAL = pageView.GENERAL_PROJECT_ID;
  const GROUP_ORDER = ['everywhere', 'project', 'chat'];

  const groupLabel = (id, projectName) => (id === 'everywhere' ? jt('memory.chat.scopeGlobal', 'Everywhere')
    : id === 'project' ? jt('memory.dialog.groupProject', 'Project: {name}', { name: String(projectName || '').trim() || jt('memory.dialog.projectFallback', 'Project') })
      : jt('memory.page.chatOnly', 'This chat only'));

  // The rows that apply to one chat, in the three groups, newest first inside each. Pure.
  function memoriesForChat(memories, chat) {
    const sessionId = String(chat?.sessionId || '').trim();
    const projectId = String(chat?.projectId || '').trim();
    const inProject = projectId && projectId !== GENERAL;
    const buckets = { everywhere: [], project: [], chat: [] };
    for (const memory of Array.isArray(memories) ? memories : []) {
      if (!memory || memory.status !== 'active') continue;
      const scope = pageView.memoryScope(memory);
      if (memory.scope_session_id) {
        if (sessionId && memory.scope_session_id === sessionId) buckets.chat.push(memory);
      } else if (scope === GENERAL) {
        buckets.everywhere.push(memory);
      } else if (inProject && scope === projectId) {
        buckets.project.push(memory);
      }
    }
    const groups = GROUP_ORDER
      .filter((id) => buckets[id].length)
      .map((id) => ({ id, label: groupLabel(id, chat?.projectName), items: sharedUtils.sortMemoriesNewestFirst(buckets[id]) }));
    return { groups, count: groups.reduce((sum, group) => sum + group.items.length, 0) };
  }

  // A stored title is often the first 120 characters of the text cut raw: shown only when it is not a start of the text.
  function shownTitle(memory) {
    const title = String(memory?.title || '').trim();
    if (!title) return '';
    const text = String(memory?.lesson_text || '').trim();
    return text.startsWith(title.replace(/(?:…|\.{3})$/, '').trim()) ? '' : title;
  }

  const railLabel = (memory) => shownTitle(memory) || String(memory.lesson_text || '').replace(/\s+/g, ' ').trim() || String(memory.title || '');

  const EDITED_AFTER_MS = 60 * 1000;
  const dayFormats = new Map(); // one formatter per locale and year flag, not one per row
  function dayFormat(withYear) {
    const locale = globalThis.jennyI18n?.locale || undefined;
    const id = `${locale || ''}|${withYear}`;
    if (!dayFormats.has(id)) dayFormats.set(id, new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}) }));
    return dayFormats.get(id);
  }
  // The day a memory shows: when it was edited, the edit day. The year only when it is not this year.
  function memoryDay(memory, nowMs) {
    const created = Date.parse(String(memory.created_at || ''));
    const updated = Date.parse(String(memory.updated_at || ''));
    const edited = Number.isFinite(created) && Number.isFinite(updated) && updated - created > EDITED_AFTER_MS;
    const time = edited ? updated : created;
    if (!Number.isFinite(time)) return { day: '', edited: false };
    const date = new Date(time);
    try {
      return { day: dayFormat(date.getFullYear() !== new Date(nowMs).getFullYear()).format(date), edited };
    } catch (_error) {
      return { day: String(edited ? memory.updated_at : memory.created_at).slice(0, 10), edited };
    }
  }

  // A bridge call that fails reads as no answer.
  const answer = (call) => Promise.resolve().then(call).catch(() => null);
  const revisionOptions = (memory) => (Number.isSafeInteger(memory?.revision) && memory.revision > 0 ? { expectedRevision: memory.revision } : {});

  function createMemoryDialog(deps) {
    const { document: doc, dialogFactory, memoryApi: getApi, getFeatures, getChat, openSettings, openMemoryInSettings, isAvailable, isMemoryOn, now } = deps || {};
    let dialog = null;
    let opened = false;
    let destroyed = false;
    let openSeq = 0; // changes on every open and close: older answers are dropped
    let loadSeq = 0; // changes on every list read: only the newest answer counts
    let byId = new Map(); // String(id) -> { memory, group }
    let footerState = { kind: 'usual', operationId: '', memory: null };
    let note = { id: '', text: '' }; // a line under the selected memory's actions
    let forgetting = false;

    const api = () => (typeof getApi === 'function' ? getApi() : getApi) || null;
    const available = () => typeof isAvailable !== 'function' || isAvailable() === true;
    const chat = () => (typeof getChat === 'function' ? getChat() : null) || {};
    const live = (seq) => !destroyed && opened && seq === openSeq;
    const nowMs = () => { const value = typeof now === 'function' ? Number(now()) : Date.now(); return Number.isFinite(value) ? value : Date.now(); };
    const memoryOff = () => typeof isMemoryOn === 'function' && isMemoryOn() === false; // only an exact false: unknown reads as on

    const button = (options) => actionButton({ plain: true, ...options, className: 'inv-md-dialog__link' });

    // ── List ──
    function setUnavailable() {
      byId = new Map();
      dialog.setList({ groups: [], emptyText: jt('memory.dialog.unavailable', 'Memory is not available here.') });
    }

    function readRows(result) {
      if (!result || typeof result !== 'object' || !Array.isArray(result.memories)) return null;
      return result.memories.map((row) => sharedUtils.normalizeApprovedMemory(row)).filter(Boolean); // memoriesForChat sorts each group
    }

    // One read of every memory, reduced to this chat's. null when memory is not available.
    async function readForChat(target) {
      const memoryApi = api();
      if (!memoryApi || typeof memoryApi.listApproved !== 'function' || !available()) return null;
      const rows = readRows(await answer(() => memoryApi.listApproved()));
      return rows ? memoriesForChat(rows, target) : null;
    }

    function showList(grouped, selectedId) {
      byId = new Map();
      const at = nowMs();
      const groups = grouped.groups.map((group) => {
        group.items.forEach((memory) => byId.set(String(memory.id), { memory, group: group.id }));
        return {
          id: group.id,
          label: group.label,
          items: group.items.map((memory) => ({
            id: String(memory.id),
            label: railLabel(memory),
            meta: rowMeta(memory, at),
            searchText: `${String(memory.title || '')} ${String(memory.lesson_text || '')}`,
          })),
        };
      });
      dialog.setList({ groups, emptyText: jt('memory.dialog.empty', 'Nothing saved yet.'), selectedId: selectedId ? String(selectedId) : undefined });
      // A kept selection does not fire onSelect: draw it again so the detail follows the new rows.
      const selected = dialog.selectedId();
      if (selected) renderDetail(String(selected), dialog.detailEl());
    }

    async function load(selectedId) {
      const seq = ++loadSeq;
      const session = openSeq;
      const grouped = await readForChat(chat());
      if (!live(session) || seq !== loadSeq) return;
      if (grouped) showList(grouped, selectedId); else setUnavailable();
    }

    // ── Detail ──
    const alwaysOn = (memory) => memory.always_on === true && !memory.scope_session_id;

    // The line under a row's name: `Kind · day`, then `Always on` when it applies.
    function rowMeta(memory, at) {
      return [
        sharedUtils.getApprovedMemoryKindLabel(memory.lesson_kind),
        memoryDay(memory, at).day,
        alwaysOn(memory) ? jt('memory.page.alwaysOn', 'Always on') : '',
      ].filter(Boolean).join(' · ');
    }

    // The detail's one quiet line: `Kind · Scope · Saved day` (`Updated day` once edited).
    function factsLine(memory, group) {
      const { day, edited } = memoryDay(memory, nowMs());
      const when = !day ? '' : edited ? jt('memory.dialog.updatedDay', 'Updated {day}', { day }) : jt('memory.dialog.savedDay', 'Saved {day}', { day });
      return [sharedUtils.getApprovedMemoryKindLabel(memory.lesson_kind), groupLabel(group, chat().projectName), when].filter(Boolean).join(' · ');
    }

    // At most two small tags: Always on, and who wrote it when that was the owner.
    function factsTags(memory) {
      const tags = [];
      if (alwaysOn(memory)) tags.push(jt('memory.page.alwaysOn', 'Always on'));
      // The same signal as the Settings memory page: `protected` is a memory the person edited, whoever wrote it first.
      if (memory.protected) tags.push(jt('memory.dialog.editedByYou', 'Edited by you'));
      else if (memory.origin === 'user') tags.push(jt('memory.dialog.savedByYou', 'Saved by you'));
      return tags.map((text) => badge({ tone: 'muted', size: 'sm', text })).join('');
    }

    function renderDetail(id, detailEl) {
      const entry = byId.get(id);
      if (!detailEl) return;
      if (!entry) { detailEl.replaceChildren(); return; }
      const { memory, group } = entry;
      const noteText = note.id === id ? note.text : '';
      const heading = shownTitle(memory);
      detailEl.innerHTML = (heading ? `<h3 class="memory-dialog-heading" dir="auto">${esc(heading)}</h3>` : '')
        + `<p class="memory-dialog-meta memory-dialog-facts"><span class="memory-dialog-facts-line">${esc(factsLine(memory, group))}</span>${factsTags(memory)}</p>`
        + `<p class="memory-dialog-text" dir="auto">${esc(memory.lesson_text)}</p>`
        + '<div class="memory-dialog-actions">'
        + actionButton({ id: 'memory-dialog-edit', label: jt('memory.dialog.editInSettings', 'Edit in Settings'), size: 'sm', dataset: { 'memory-dialog-action': 'edit' } })
        + actionButton({ id: 'memory-dialog-forget', label: jt('memory.page.forget', 'Forget'), variant: 'ghost', size: 'sm', className: 'memory-dialog-forget', disabled: forgetting, dataset: { 'memory-dialog-action': 'forget' } })
        + '</div>'
        + (noteText ? `<p class="memory-dialog-note" role="status">${esc(noteText)}</p>` : '');
      detailEl?.addEventListener('click', onDetailClick); // the same handler twice is added once; the pane goes with the overlay
    }

    function selectedEntry() {
      return byId.get(String(dialog?.selectedId?.() ?? '')) || null;
    }

    function onDetailClick(event) {
      const control = event.target?.closest?.('[data-memory-dialog-action]');
      const entry = selectedEntry();
      if (!control || !entry || control.disabled) return;
      if (control.dataset.memoryDialogAction === 'edit') {
        const { memory } = entry;
        dialog.close();
        if (typeof openMemoryInSettings === 'function') openMemoryInSettings(memory);
      } else if (control.dataset.memoryDialogAction === 'forget') {
        forget(entry.memory, control);
      }
    }

    // ── Forget and Undo ──
    async function forget(memory, control) {
      const memoryApi = api();
      if (forgetting || !memoryApi) return;
      forgetting = true;
      control.disabled = true;
      const session = openSeq;
      const deleted = await answer(() => memoryApi.delete(memory.id, memory.project_id || undefined, revisionOptions(memory)));
      forgetting = false;
      if (!live(session)) return;
      if (deleted?.deleted === true) {
        const operationId = deleted.undoable === true && typeof deleted.operation_id === 'string' ? deleted.operation_id : '';
        footerState = { kind: 'forgotten', operationId, memory };
        note = { id: '', text: '' };
        byId.delete(String(memory.id));
        showList(regroup(), undefined);
        renderFooter();
        // The Forget button that was pressed is gone: focus goes to Undo, else to the dialog.
        const footer = dialog.footerEl();
        (footer?.querySelector('[data-memory-dialog-footer="undo"]') || footer?.closest('[role="dialog"]'))?.focus?.();
        return;
      }
      note = { id: String(memory.id), text: jt('memory.dialog.forgetFailed', 'Could not forget this memory.') };
      await load(memory.id);
      if (!live(session)) return;
      const again = String(dialog.selectedId?.() ?? '') === String(memory.id) ? dialog.detailEl()?.querySelector('[data-memory-dialog-action="forget"]') : null;
      (again || dialog.footerEl()?.closest('[role="dialog"]'))?.focus?.();
    }

    // The rows still listed, grouped again after one left.
    function regroup() {
      const rows = [...byId.values()].map((entry) => entry.memory);
      return memoriesForChat(rows, chat());
    }

    async function undo() {
      const { operationId, memory } = footerState;
      const memoryApi = api();
      if (!operationId || !memory || !memoryApi || typeof memoryApi.undoChange !== 'function') return;
      const session = openSeq;
      footerState = { ...footerState, busy: true };
      renderFooter();
      const restored = await answer(() => memoryApi.undoChange(operationId, memory.project_id || undefined));
      if (!live(session)) return;
      if (restored?.status === 'saved') {
        footerState = { kind: 'usual', operationId: '', memory: null };
        renderFooter();
        await load(memory.id);
        return;
      }
      footerState = { kind: 'undoFailed', operationId: '', memory: null };
      renderFooter();
    }

    // ── Footer ──
    function footerStatus() {
      if (footerState.kind === 'forgotten') {
        return `<span role="status">${esc(jt('memory.dialog.forgotten', 'Forgotten.'))}</span>`
          + (footerState.operationId
            ? button({ id: 'memory-dialog-undo', label: jt('memory.actions.undo', 'Undo'), disabled: footerState.busy === true, dataset: { 'memory-dialog-footer': 'undo' } })
            : '');
      }
      if (footerState.kind === 'undoFailed') return `<span role="status">${esc(jt('memory.dialog.undoFailed', 'Could not undo.'))}</span>`;
      if (memoryOff()) return esc(jt('memory.dialog.footerOff', 'Memory is off for this chat. Saved notes are not used until you turn it on.'));
      return esc(getFeatures?.()?.memory?.askBeforeSaving === true
        ? jt('memory.dialog.footerAsk', 'Jenny asks before saving a note.')
        : jt('memory.dialog.footerSaves', 'Jenny saves notes as you talk.'));
    }

    function renderFooter() {
      const footer = dialog?.footerEl?.();
      if (!footer) return;
      const hadFocus = Boolean(footer.contains?.(doc?.activeElement));
      footer.innerHTML = `<div class="inv-md-dialog__footer-status">${footerStatus()}</div>`
        + `<div class="inv-md-dialog__footer-actions">${button({ id: 'memory-dialog-settings', label: jt('memory.dialog.settingsLink', 'Memory settings'), dataset: { 'memory-dialog-footer': 'settings' } })}</div>`;
      footer.addEventListener('click', onFooterClick); // the same handler twice is added once
      // The re-draw destroyed the control that had focus: keep it in the dialog.
      if (hadFocus) (footer.querySelector('[data-memory-dialog-footer="undo"]:not(:disabled)') || footer.closest('[role="dialog"]'))?.focus?.();
    }

    function onFooterClick(event) {
      const control = event.target?.closest?.('[data-memory-dialog-footer]');
      if (!control || control.disabled) return;
      if (control.dataset.memoryDialogFooter === 'undo') {
        undo();
      } else if (control.dataset.memoryDialogFooter === 'settings') {
        dialog.close();
        if (typeof openSettings === 'function') openSettings('memories', { refresh: true });
      }
    }

    // ── Public ──
    function reset() {
      opened = false;
      openSeq += 1;
      loadSeq += 1;
      byId = new Map();
      footerState = { kind: 'usual', operationId: '', memory: null };
      note = { id: '', text: '' };
      forgetting = false;
    }

    function open(options = {}) {
      if (destroyed || typeof dialogFactory !== 'function') return false;
      if (!dialog) dialog = dialogFactory({ document: doc });
      if (!dialog) return false;
      if (opened) dialog.close();
      reset();
      const shown = dialog.open({
        title: jt('memory.settings.memoryLabel', 'Memory'),
        subtitle: memoryOff() ? jt('memory.dialog.subtitleOff', 'Memory is off for this chat') : jt('memory.dialog.subtitle', 'What Jenny has saved and can use in this chat'),
        closeLabel: jt('common.close', 'Close'),
        listLabel: jt('memory.dialog.listLabel', 'Saved memories'),
        search: { label: jt('memory.dialog.search', 'Search memory'), placeholder: jt('memory.dialog.search', 'Search memory'), noneText: jt('memory.dialog.searchNone', 'No memory matches.') },
        ...(options.switcher ? { switcher: { label: options.switcher.label, options: options.switcher.options, value: 'memory', onChange: (value) => { if (typeof options.switcher.onSwitch === 'function') options.switcher.onSwitch(value); } } } : {}),
        ...(options.instant !== undefined ? { instant: options.instant } : {}),
        ...(options.initialFocus !== undefined ? { initialFocus: options.initialFocus } : {}),
        fallbackFocusTo: options.fallbackFocusTo || options.opener || undefined,
        onSelect: (id, detailEl) => {
          if (note.id && note.id !== String(id)) note = { id: '', text: '' };
          renderDetail(String(id), detailEl);
        },
        onClose: () => {
          reset();
          // The opener reads its count again (a Forget or an Undo may have changed it).
          if (typeof options.onClose === 'function') { try { options.onClose(); } catch (_error) { /* the caller's own */ } }
        },
      });
      if (shown === false) return false;
      opened = true;
      dialog.setList({ groups: [], emptyText: jt('common.loading', 'Loading…') });
      renderFooter();
      // The dialog is up at once; the list waits for the chat's project (`whenChat`, the opener's one local read).
      const session = openSeq;
      Promise.resolve(options.whenChat).catch(() => null).then(() => { if (live(session)) load(); });
      return true;
    }

    // The rows the list would show for one chat; null when memory is not available.
    async function count(target) {
      const grouped = await readForChat(target || chat());
      return grouped ? grouped.count : null;
    }

    function close() {
      if (dialog && opened) dialog.close();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      reset();
      dialog?.destroy?.();
      dialog = null;
    }

    return { open, count, close, destroy, isOpen: () => opened && Boolean(dialog?.isOpen?.()) };
  }

  return { createMemoryDialog, memoriesForChat, shownTitle };
});
