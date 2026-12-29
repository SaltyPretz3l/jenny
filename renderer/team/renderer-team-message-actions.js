/* Message actions for one team channel timeline or thread column (row 123, slices 2a-5b/2a-6a; row 259 C1/C2/C6/C7):
 * action row, Reply in thread, Copy/Copy as Markdown/Copy with source/Copy link, Send to Jenny, D2 A selection/link/code
 * right-click menu, inline Markdown (edited) history (D3 B), edit in place, two-step delete confirm, mark unread, outbox
 * Retry/Dismiss, and single-key shortcuts (R, E, L, P, Delete, Esc). Host text is untrusted: escape via `escapeHtml`. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-chat-writes'), require('./renderer-team-message-row'), require('./renderer-team-link'),
      require('./renderer-team-marks'), require('./renderer-team-receipts'), require('./renderer-team-pop'), require('./renderer-team-decision-save'), require('./renderer-team-pin'));
    return;
  }
  root.rendererTeamMessageActions = factory(root.rendererTeamChatWrites, root.rendererTeamMessageRow, root.rendererTeamLink,
    root.rendererTeamMarks, root.rendererTeamReceipts, root.rendererTeamPop, root.rendererTeamDecisionSave, root.rendererTeamPin);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (chatWrites, rows, links, marksModule, receiptsModule, popModule, decisionModule, pinModule) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const REPLY = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4h10v6H7l-3 2.5V10H3z"/></svg>';
  const LINK = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7 9a2.5 2.5 0 0 0 3.5 0l2-2a2.5 2.5 0 0 0-3.5-3.5l-.7.7M9 7a2.5 2.5 0 0 0-3.5 0l-2 2A2.5 2.5 0 0 0 7 12.5l.7-.7"/></svg>';
  const COPIED_MS = 1800;
  const DOTS = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></svg>';
  const reason = chatWrites.failText;
  // Copy with source (row 175 F12): a link to another message means nothing in a quote, so `jenny-team:` tokens go.
  const TEAM_TOKEN = /jenny-team:[A-Za-z0-9_/-]+/gu;
  const pad = (n) => String(n).padStart(2, '0');
  function dayOf(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
  }
  // A Markdown quote: "> **Name**, #channel or project, date", then each line of the text behind "> ". Plain text for
  // the clipboard (the text's own markup stays as written). Attachments and previews are never part of `text`.
  function buildQuote({ name, where, date, text }) {
    const head = '> **' + String(name || '') + '**' + [where, date].filter(Boolean).map((part) => ', ' + part).join('');
    const body = String(text || '').replace(TEAM_TOKEN, '').replace(/[ \t]+$/gmu, '').trim();
    const quoted = body ? body.split(/\r\n|\r|\n/u).map((line) => '> ' + line) : [];
    return [head].concat(quoted).join('\n');
  }

  function inv() { return globalThis.inventory || {}; }
  function menuApi() { return (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null; }
  function fallback() { return globalThis.rendererTeamContextFallback || (typeof require === 'function' ? require('./renderer-team-context-fallback') : null); }
  function jenny() { return globalThis.rendererTeamChannelJenny || (typeof require === 'function' ? require('./renderer-team-channel-jenny') : null); }
  const ticketLinks = () => globalThis.rendererTeamTicketLinks || (typeof require === 'function' ? require('./renderer-team-ticket-links') : null); // row 272
  const bookmarks = () => globalThis.rendererTeamBookmarks || (typeof require === 'function' ? require('./renderer-team-bookmarks') : null);
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);
  function isTextField(el) { return Boolean(el && (el.isContentEditable || /^(TEXTAREA|INPUT|SELECT)$/.test(el.tagName))); }

  // `ctx()`: { me, online, canWrite, isOwner, nameOf(id), knownName(id) }; `holdRead(on)` sets read hold;
  // `list()` returns shown messages; `inThread` drops Reply/Mark unread; `onReply(message)` opens a thread.
  function createActions({ root, chat, teamId, channelId, ctx, writes, redraw, holdRead = () => false, focusComposer, list = null, inThread = false, onReply = null, pop = null }) {
    let editing = null; // { id, rev, names }
    let confirm = null; // { kind: 'delete' | 'discard', id }
    let menuOpen = false;
    let disposed = false;
    const actsMarkup = new Map();
    let copied = null; // { el, timer }: the toast after Copy link
    const notes = new Map(); // 'msg:<id>' or 'entry:<id>' -> words of the last refusal there
    const asking = new Set(); // message ids with chatAskJenny in flight

    const win = root.ownerDocument.defaultView;
    let marksRead = false; // bookmarks are read with the first message drawn, never before there is one
    const shown = () => (list ? list() : chat.timeline(teamId, channelId).list);
    const messageOf = (id) => shown().find((m) => m.id === id) || null;
    const rowOf = (id) => rows.rowOf(root, id);
    // Reactions, pins and "Seen by" open in one popover per host; earlier versions expand inline under the row.
    const pops = pop || popModule.createPop({ host: root.closest('.team-thread') || root.closest('.team-main') || root });
    const marks = marksModule.createMarks({ chat, teamId, channelId, ctx, writes, redraw, messageOf, rowOf, pop: pops });
    const receipts = receiptsModule.createReceipts({ chat, teamId, channelId, ctx, writes, pop: pops, rowOf, onChange: redraw });
    // Save as decision (row 223 Phase 4): the form sits in the message's foot; its typed words stay out of the row's signature.
    const decisions = decisionModule.createDecisionSave({ root, call: (method, payload) => writes.call(method, payload), errorText: (error) => reason({ error }), redraw,
      say: (text) => sayCopied(text), focusRow: (id) => { const row = rowOf(id); if (row) row.focus(); } });
    // Pin to board… (row 223 Phase 7): the list and its toast are drawn in the same host as the popover, which a redraw of the row leaves alone.
    const pins = pinModule.createPin({ teamId, call: (method, payload) => writes.call(method, payload), errorText: (error) => reason({ error }), host: () => root.closest('.team-thread') || root.closest('.team-main') || root });
    const tickets = ticketLinks().createConversation({ root, teamId, where: channelId.startsWith('chan_dm_') ? null : { channel_id: channelId }, project: () => ctx().project || null,
      ctx: () => { const c = ctx(); return { me: c.me, online: c.online, canWrite: c.canWrite, nameOf: c.nameOf, textName: c.knownName }; }, errorText: (error) => reason({ error }), redraw, say: (text) => sayCopied(text) });
    const modal = teamModal().createModalHost({ id: inThread ? 'team-thread-msg-modal' : 'team-msg-modal', doc: () => root.ownerDocument });
    const offChat = chat.subscribe?.((change) => { if (change?.team_id === teamId && confirm) { if (inThread) queueMicrotask(syncModal); else syncModal(); } });
    // An edit or delete of this message that is queued (not failed): a second one would be built on the old rev.
    const changing = (id) => chat.pending(teamId).some((e) => e && e.message_id === id && e.state !== 'failed' && (e.operation === 'edit' || e.operation === 'delete'));
    const canEdit = (message, c) => Boolean(c.canWrite && message && !message.deleted && rows.isOwnMessage(message, c.me) && !changing(message.id));
    const canDelete = (message, c) => Boolean(c.canWrite && message && !message.deleted && (rows.isOwnMessage(message, c.me) || c.isOwner) && !changing(message.id));

    // ------------------------------------------------------------ drawing

    function button(label, action, { entryId = '', variant = 'ghost', busy = false } = {}) {
      const dataset = { 'team-msg-action': action };
      if (entryId) dataset['entry-id'] = entryId;
      return inv().actionButton({ label, size: 'sm', variant, className: 'team-foot-btn', dataset, disabled: busy });
    }
    function failed(text) { return '<span class="team-failed">' + escapeHtml(text) + '</span>'; }

    // The foot words for an outbox entry: queued, or failed with Retry and Delete (a post) or Dismiss.
    function entryFoot(entry, c) {
      const id = entry.entry_id;
      let html;
      if (entry.state !== 'failed') {
        const text = entry.operation === 'edit' ? jt('team.out.saving', 'Saving your edit')
          : entry.operation === 'delete' ? jt('team.out.deleting', 'Deleting')
            : c.online ? jt('team.chat.sending', 'Sending') : jt('team.chat.sendsLater', 'Sends when reconnected');
        html = '<span class="team-queued">' + escapeHtml(text) + '</span>';
      } else {
        const why = reason({ error: entry.error });
        const text = entry.operation === 'edit' ? jt('team.out.editFailed', 'Your edit was not saved. {reason}', { reason: why })
          : entry.operation === 'delete' ? jt('team.out.deleteFailed', 'Not deleted. {reason}', { reason: why })
            : jt('team.out.notSent', 'Not sent. {reason}', { reason: why });
        const busy = writes.isBusy('retry:' + id) || writes.isBusy('discard:' + id);
        const resent = writes.wasResent(id); // sent again already: only its discard is owed
        html = failed(text) + (resent ? '' : button(jt('team.out.retry', 'Retry'), 'retry', { entryId: id, busy }))
          + button(entry.operation === 'post' && !resent ? jt('team.out.delete', 'Delete') : jt('team.out.dismiss', 'Dismiss'), 'discard', { entryId: id, busy });
      }
      const note = notes.get('entry:' + id);
      return html + (note ? failed(note) : '');
    }

    // Action-row buttons between Add reaction and More (shared with the message menu so they cannot drift).
    function rowButtons(deleted, c) {
      const list = [];
      if (!inThread && onReply) list.push({ action: 'reply', label: jt('team.acts.reply', 'Reply in thread'), title: jt('team.acts.replyKey', 'Reply in thread (R)'), key: 'R', icon: REPLY });
      if (!deleted && !c.direct) list.push({ action: 'copy-link', label: jt('team.link.copyLabel', 'Copy link'), title: jt('team.link.copy', 'Copy link (L)'), key: 'L', icon: LINK });
      return list;
    }
    // What a row button does (a click on it, or its entry in the message menu).
    function runButton(action, id) {
      if (action === 'reply') openThread(id);
      else if (action === 'copy-link') void copyLink(id);
    }

    // One markup for live messages (with Copy link, never in a direct conversation: slice 2d) and one for deleted ones.
    function actsHtml(deleted, c) {
      const at = deleted || c.direct ? 1 : 0;
      const key = at + (deleted ? '' : marks.actsKey(c));
      if (actsMarkup.has(key)) return actsMarkup.get(key);
      const react = deleted ? '' : marks.smileyHtml(c);
      const label = jt('team.acts.more', 'More actions');
      const own = rowButtons(deleted, c).map((b) => inv().actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: b.label, title: b.title, tabIndex: -1,
        dataset: { 'team-msg-action': b.action }, trustedHtml: b.icon })).join('');
      const html = '<div class="team-acts" role="toolbar" aria-label="' + escapeHtml(jt('team.acts.label', 'Message actions')) + '">' + react + own
        + inv().actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: label, title: label, ariaHaspopup: 'menu', tabIndex: -1,
          dataset: { 'team-msg-action': 'more' }, trustedHtml: DOTS }) + '</div>';
      actsMarkup.set(key, html);
      return html;
    }

    // Save is greyed with its reason while the box is empty.
    function syncSave(box) {
      const save = box.closest('.team-edit') && box.closest('.team-edit').querySelector('[data-team-msg-action="edit-save"]');
      if (!save) return;
      const empty = !box.value.trim();
      save.disabled = empty;
      if (empty) save.title = jt('team.edit.saveEmpty', 'Type a message first.'); else save.removeAttribute('title');
    }

    function editHtml() {
      return '<div class="team-edit"><textarea class="team-edit__input" rows="2" dir="auto" spellcheck="true" aria-label="'
        + escapeHtml(jt('team.edit.label', 'Edit message')) + '"></textarea><div class="team-edit__bar">'
        + '<span class="team-edit__hint" role="status">' + escapeHtml(jt('team.edit.hint', 'Enter to save · Esc to cancel')) + '</span>'
        + button(jt('settings.team.cancel', 'Cancel'), 'edit-cancel') + button(jt('team.edit.save', 'Save'), 'edit-save', { variant: 'primary' })
        + '</div></div>';
    }

    function syncModal() {
      if (disposed) return;
      const c = confirm;
      const del = c?.kind === 'delete';
      const m = del ? messageOf(c.id) : null;
      const e = c?.kind === 'discard' ? entryOf(c.id) : null;
      const busy = !c ? false : del ? writes.isBusy('delete:' + c.id) : writes.isBusy('retry:' + c.id) || writes.isBusy('discard:' + c.id);
      if (!c || (del ? !m || m.deleted || (!busy && !canDelete(m, ctx())) : !e || e.state !== 'failed' || writes.wasResent(c.id))) { confirm = null; modal.sync(null); return; }
      const note = notes.get((del ? 'msg:' : 'entry:') + c.id);
      modal.sync({
        key: c.kind + ':' + c.id, tone: 'danger', canClose: () => !busy, onClose: () => { confirm = null; },
        title: del ? jt('team.actions.messageDelete', 'Delete message') : jt('team.out.discardConfirm', 'Discard this unsent message?'),
        summary: del ? jt('team.delete.confirm', 'Delete this message? Its edits, reactions, files and pin go with it. This cannot be undone.') : '',
        bodyHtml: note ? '<p class="team-set-note" role="alert" dir="auto">' + escapeHtml(note) + '</p>' : '',
        actions: [{ id: 'cancel', label: jt('settings.team.cancel', 'Cancel'), variant: 'secondary', disabled: busy }, { id: 'confirm', label: del ? jt('team.out.delete', 'Delete') : jt('team.out.discard', 'Discard'), variant: 'primary', disabled: busy }],
        onAction: (action) => { if (action === 'confirm' && !busy) void (del ? confirmDelete(c.id) : outboxAction('discard', c.id, true)); },
        restoreFocus: () => (del ? rowOf(c.id) : [...root.querySelectorAll('[data-team-msg-action="discard"]')].find((b) => b.dataset.entryId === c.id)) || root.querySelector('.team-msg[tabindex="0"], .team-msg') || root,
      });
    }

    // What the timeline draws for a message row: { sig, edit, chips, pin, facts, foot, acts, after, versionsOpen }.
    function parts(message, related, c, extra = {}) {
      if (!marksRead) { marksRead = true; void bookmarks()?.refresh(win); }
      if (confirm) syncModal();
      if (editing && editing.id === message.id) return { sig: 'edit', edit: editHtml(), foot: '', acts: '', after: '', versionsOpen: false };
      const mark = marks.parts(message, c);
      const seen = extra.seen && !message.deleted ? receipts.seenHtml(message, c) : '';
      const verSig = receipts.versionsSig(message);
      const after = verSig ? receipts.inlineVersionsHtml(message, c, root.ownerDocument) : '';
      const foot = related.map((entry) => entryFoot(entry, c)).join('')
        + (notes.has('msg:' + message.id) ? failed(notes.get('msg:' + message.id)) : '') + mark.note;
      const made = message.deleted ? { html: '', sig: '' } : tickets.partFor([message.id], message.text, message.author?.kind === 'jenny');
      return { sig: [foot, mark.sig, seen, verSig, c.canWrite, c.isOwner, c.online, decisions.sig(message.id), made.sig].join('|'), edit: '', chips: mark.chips, pin: mark.pin, facts: seen,
        foot: foot + decisions.html(message.id), acts: actsHtml(Boolean(message.deleted), c), after: after + made.html, versionsOpen: Boolean(verSig) };
    }

    // A queued or failed post's foot.
    function pendingParts(entry, c) {
      if (confirm) syncModal();
      const foot = entryFoot(entry, c);
      return { sig: foot, foot };
    }

    // ------------------------------------------------------------ edit

    // While an edit is open, any other way into an edit or a delete puts the focus back in it.
    function backToEdit() {
      if (!editing) return false;
      const box = rowOf(editing.id) && rowOf(editing.id).querySelector('.team-edit__input');
      if (!box) { editing = null; return false; } // its row is gone, so is the edit
      box.focus();
      return true;
    }

    function openEdit(id) {
      if (backToEdit()) return true;
      const c = ctx();
      const message = messageOf(id);
      if (!canEdit(message, c)) return false;
      confirm = null;
      modal.close({ restore: false, reason: 'edit' });
      const names = new Map();
      editing = { id, rev: message.rev, names };
      redraw();
      const box = rowOf(id) && rowOf(id).querySelector('.team-edit__input');
      if (!box) { editing = null; return false; }
      box.value = chatWrites.toDisplay(message.text, c.knownName, names);
      syncSave(box);
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
      return true;
    }

    function closeEdit({ toComposer = true } = {}) {
      if (!editing) return;
      const id = editing.id;
      editing = null;
      redraw();
      if (toComposer && focusComposer && focusComposer()) return;
      const row = rowOf(id);
      if (row) row.focus();
    }

    async function saveEdit() {
      if (!editing) return;
      const { id, rev, names } = editing;
      const row = rowOf(id);
      const box = row && row.querySelector('.team-edit__input');
      const message = messageOf(id);
      if (!box || !message) return;
      if (!box.value.trim()) return;
      const text = chatWrites.toWire(box.value, names);
      if (text === message.text) { closeEdit({ toComposer: false }); return; }
      const save = row.querySelector('[data-team-msg-action="edit-save"]');
      if (save) save.disabled = true;
      let answer;
      // Save comes back on every path (no answer, a throw), so an edit still open can be sent again.
      try { answer = await writes.edit(channelId, id, text, rev); } finally { if (save && save.isConnected) syncSave(box); }
      if (answer === null || disposed || !editing || editing.id !== id) return;
      if (answer.ok) { closeEdit({ toComposer: false }); return; }
      const hint = row.querySelector('.team-edit__hint');
      if (hint) hint.textContent = reason(answer);
    }

    // The last message of yours that can be edited (Up in an empty composer).
    function editLast() {
      if (backToEdit()) return true;
      const c = ctx();
      const messages = shown();
      for (let i = messages.length - 1; i >= 0; i -= 1) if (canEdit(messages[i], c)) return openEdit(messages[i].id);
      return false;
    }

    // Opens the message's thread; while an edit is open it goes back to the edit instead.
    function openThread(id) {
      const message = messageOf(id);
      if (backToEdit() || !message || !onReply) return false;
      onReply(message);
      return true;
    }

    // ------------------------------------------------------------ delete, unread, outbox

    function askDelete(id) {
      if (backToEdit() || !canDelete(messageOf(id), ctx())) return;
      confirm = { kind: 'delete', id };
      notes.delete('msg:' + id);
      syncModal();
    }
    async function confirmDelete(id) {
      if (!canDelete(messageOf(id), ctx())) { confirm = null; syncModal(); return; }
      const req = writes.remove(channelId, id);
      syncModal();
      const answer = await req;
      if (answer === null || disposed) return;
      if (answer.ok) { if (confirm?.kind === 'delete' && confirm.id === id) confirm = null; } else { notes.set('msg:' + id, reason(answer)); redraw(); }
      syncModal();
    }

    async function markUnread(id) {
      const message = messageOf(id);
      if (!message) return;
      const held = holdRead(true);
      const answer = await chat.markUnread(teamId, channelId, message.seq);
      if (disposed) return;
      if (answer.ok) { notes.delete('msg:' + id); holdRead(true, message.seq - 1); } // the timeline draws its New line here
      else {
        holdRead(held); // the channel was not marked unread: it may be marked read again
        notes.set('msg:' + id, jt('team.out.unreadFailed', 'Could not mark this unread. {reason}', { reason: reason(answer) }));
      }
      redraw();
    }

    function entryOf(entryId) { return chat.pending(teamId).find((e) => e.entry_id === entryId) || null; }

    // A failed post's text back into an empty composer (its team-restore hook); false when the composer cannot take it.
    function putBack(entry, probe = false) {
      const host = inThread ? root.closest('.team-thread') : root.closest('.team-main');
      const slot = host && host.querySelector(inThread ? '[data-team-region="thread-composer"]' : '[data-team-region="composer"]');
      if (!slot) return false;
      const detail = { text: entry.text, done: false, probe };
      slot.dispatchEvent(new (root.ownerDocument.defaultView.CustomEvent)('team-restore', { detail }));
      return detail.done;
    }

    async function outboxAction(action, entryId, confirmed = false) {
      const entry = entryOf(entryId);
      if (!entry || (confirmed && (entry.state !== 'failed' || writes.wasResent(entryId)))) { if (confirm?.kind === 'discard' && confirm.id === entryId) { confirm = null; syncModal(); } return; }
      notes.delete('entry:' + entryId);
      const back = action === 'discard' && !confirmed && entry.operation === 'post' && !writes.wasResent(entryId);
      if (back && !putBack(entry, true)) { confirm = { kind: 'discard', id: entryId }; syncModal(); return; }
      const target = entry.message_id ? messageOf(entry.message_id) : null;
      const req = action === 'retry' ? writes.retry(entry, target ? target.rev : 1) : writes.discard(entryId);
      if (confirm?.kind === 'discard' && confirm.id === entryId) syncModal();
      const answer = await req;
      if (answer === null || disposed) return;
      if (!answer.ok) notes.set('entry:' + entryId, reason(answer));
      else { if (confirm?.kind === 'discard' && confirm.id === entryId) confirm = null; if (back) putBack(entry); }
      redraw();
      syncModal();
    }

    // ------------------------------------------------------------ clipboard & Send to Jenny

    // Toast over the log this row is in; one at a time, gone after 1.8 s.
    function sayCopied(text) {
      const host = root.closest('.team-thread') || root.closest('.team-main') || root;
      if (copied) { clearTimeout(copied.timer); copied.el.remove(); }
      const el = root.ownerDocument.createElement('div');
      el.className = 'team-copied';
      el.innerHTML = '<div class="inv-toast" role="status" aria-live="polite"><div class="inv-toast__body"><div class="inv-toast__message">'
        + escapeHtml(text) + '</div></div></div>';
      host.appendChild(el);
      const mine = { el, timer: 0 };
      mine.timer = setTimeout(() => { el.remove(); if (copied === mine) copied = null; }, COPIED_MS);
      copied = mine;
    }

    async function writeClip(text, okText, failText = jt('team.message.copyFailed', 'The message could not be copied.')) {
      const clipboard = globalThis.window && globalThis.window.jennyShell && globalThis.window.jennyShell.clipboard;
      let ok;
      try { ok = Boolean(text && clipboard && typeof clipboard.writeText === 'function') && (await clipboard.writeText(text), true); } catch (_error) { ok = false; }
      if (!disposed) sayCopied(ok ? okText : failText);
      return ok;
    }

    async function copyLink(id) {
      const message = messageOf(id);
      if (!message || message.deleted || !Number.isSafeInteger(message.seq) || ctx().direct) return false;
      const token = links.build({ teamId, channelId, seq: message.seq, messageId: message.id, rootId: message.thread_root_id || null });
      await writeClip(token, jt('team.link.copied', 'Link copied'), jt('team.link.copyFailed', 'The link could not be copied.'));
      return true;
    }

    // The text Copy takes (also the bookmark's excerpt): as written, or as the row shows it, mentions as names.
    function bodyText(message, asMarkdown) {
      const id = message.id;
      const c = ctx();
      let text = chatWrites.toDisplay(message.text, c.knownName, new Map());
      if (!asMarkdown) {
        const body = rowOf(id) && rowOf(id).querySelector('.team-msg__text');
        if (body) {
          const clone = body.cloneNode(true);
          for (const el of clone.querySelectorAll('.team-msg__edited')) el.remove();
          text = chatWrites.toDisplay(clone.textContent || '', c.knownName, new Map()).trim() || text.trim();
        } else text = text.trim();
      }
      return text;
    }
    function copyBody(id, asMarkdown) {
      const message = messageOf(id);
      if (!message || message.deleted) return false;
      return writeClip(bodyText(message, asMarkdown), jt('team.conv.copied', 'Copied'));
    }

    // Private bookmarks (renderer-team-bookmarks.js): any saved message, for readers and offline too.
    function bookmarkItem(message, c) {
      if (message.deleted || !Number.isSafeInteger(message.seq) || message.seq < 1) return null;
      const channel = message.channel_id || channelId;
      return bookmarks()?.menuItem(win, teamId, { target: { channel_id: channel, seq: message.seq, message_id: message.id, root_id: message.thread_root_id || null },
        messageAt: message.created_at, text: () => bodyText(message, false), where: () => (typeof c.channelTitleOf === 'function' ? c.channelTitleOf(channel) : c.channelTitle) }, sayCopied) || null;
    }

    async function copyWithSource(id, selected = null) {
      const message = messageOf(id);
      if (!message || message.deleted) return false;
      const c = ctx();
      const where = typeof c.channelTitleOf === 'function' ? c.channelTitleOf(message.channel_id || channelId) : c.channelTitle;
      const text = selected !== null ? String(selected) : chatWrites.toDisplay(message.text, c.knownName, new Map());
      const quote = buildQuote({ name: c.author(message.author).name, where, date: dayOf(message.created_at), text });
      await writeClip(quote, jt('team.message.copiedWithSource', 'Copied with source'));
      return true;
    }

    // F13: send an existing live human message to Jenny in a channel without posting a duplicate.
    function sendToJennyItem(message, c) {
      if (message.deleted || c.direct || !message.author || message.author.kind !== 'member') return null;
      const opt = jenny() ? jenny().mentionOption(c) : null;
      const why = c.archived ? jt('team.actions.archived', 'Archived channels are read-only.')
        : (opt && opt.disabled ? opt.why : !c.canWrite ? jt('team.jenny.readOnly', 'Read-only members can’t ask Jenny.')
          : !c.online ? jt('team.actions.offline', 'Available when the team is online.')
            : !opt ? jt('team.actions.jennyUnavailable', 'Jenny is not available here right now.')
              : asking.has(message.id) ? jt('team.actions.busy', 'Wait for the last action to finish.') : '');
      const fb = fallback();
      return { label: jt('team.actions.sendToJenny', 'Send to Jenny'), value: 'send-to-jenny', iconHtml: fb ? fb.SPARK_ICON : '',
        ...(why ? { disabled: true, description: why } : {}), action: () => { void sendToJenny(message.id); } };
    }

    async function sendToJenny(id) {
      const message = messageOf(id);
      if (!message || message.deleted || asking.has(id)) return;
      asking.add(id);
      let answer;
      try { answer = await writes.call('chatAskJenny', { channel_id: channelId, message_id: id }); } finally { asking.delete(id); }
      if (disposed || !answer) return;
      if (!answer.ok) { sayCopied(reason(answer)); return; }
      const rootId = (typeof answer.root_id === 'string' && answer.root_id) || message.thread_root_id || message.id;
      if (!inThread && onReply) onReply({ ...message, id: rootId, thread_root_id: null });
    }

    // ------------------------------------------------------------ menu and keys

    // Pin to board… (row 223 Phase 7): a project's channel pins into that project, any other channel into a project this member writes; a read-only member writes none.
    function pinItem(message, c, excerpt = '') {
      const project = (c.kind === 'project' || c.kind === 'project_sub') && c.project ? c.project : null;
      const choices = (project ? [project] : pins.projectChoices()).map((p) => ({ id: p.id, name: p.name, role: c.canWrite ? p.role : 'reader' }));
      const more = () => { const row = rowOf(message.id); return row && row.querySelector('[data-team-msg-action="more"]'); };
      return pins.menuItem({ choices, source: { kind: 'message', channel_id: channelId, message_id: message.id }, excerpt, blocked: c.online ? '' : jt('team.actions.offline', 'Available when the team is online.'), anchor: more(), back: more });
    }

    // More's entries for a message: Add reaction, Pin, Save as decision, Send to Jenny; then Copy, Pin to board, Edit, Delete, Mark unread.
    function moreItems(message, c) {
      const id = message.id;
      const items = [];
      if (!message.deleted) items.push(
        { label: jt('team.actions.copy', 'Copy'), value: 'copy', action: () => { void copyBody(id, false); } },
        { label: jt('team.actions.copyMarkdown', 'Copy as Markdown'), value: 'copy-markdown', action: () => { void copyBody(id, true); } },
        { label: jt('team.message.copyWithSource', 'Copy with source'), value: 'copy-source', action: () => { void copyWithSource(id); } },
      );
      if (!message.deleted && !c.direct && !inThread) items.push(pinItem(message, c));
      const bookmark = bookmarkItem(message, c);
      if (bookmark) items.push(bookmark);
      if (canEdit(message, c)) items.push({ label: jt('team.acts.edit', 'Edit'), value: 'edit', shortcutHint: 'E', action: () => { openEdit(id); } });
      if (canDelete(message, c)) items.push({ label: jt('team.acts.delete', 'Delete'), value: 'delete', shortcutHint: 'Del', shortcutKeys: 'Delete', action: () => { askDelete(id); } });
      if (!inThread) items.push({ label: jt('team.acts.unread', 'Mark unread'), value: 'unread', action: () => { void markUnread(id); } });
      const first = marks.menuItems(message);
      if (first.length) { // Save as decision follows Pin (none on a deleted message)
        const project = (c.kind === 'project' || c.kind === 'project_sub') && c.project ? c.project : null;
        first.push(decisions.menuItem({ project, writer: Boolean(project && c.canWrite && (project.role === 'writer' || project.role === 'admin')),
          open: () => decisions.open({ key: id, project, ref: { kind: 'message', channel_id: channelId, message_id: id }, text: message.text, nameOf: c.knownName }) }));
        first.push(tickets.menuItem({ source: c.direct ? null : { kind: 'message', channel_id: channelId, message_id: id }, text: message.text }));
        const ask = sendToJennyItem(message, c);
        if (ask) first.push(ask);
      }
      if (first.length && items.length) first.push({ separator: true });
      items.unshift(...first);
      return items;
    }

    // More's list from its button; `whole` (a right-click at `point`, ContextMenu, Shift+F10) prepends the row's own buttons.
    // On selected text/link/code (D2 A), shows selection/target actions first with a `Message actions` submenu.
    function openMenu(row, { whole = false, point = null, event = null } = {}) {
      const menu = menuApi();
      const id = row && row.dataset.messageId;
      const message = id && messageOf(id);
      if (!menu || typeof menu.show !== 'function' || !message) return;
      const c = ctx();
      const rowItems = moreItems(message, c);
      if (whole) {
        const own = rowButtons(Boolean(message.deleted), c).map((b) => ({ label: b.label, value: b.action, shortcutHint: b.key, action: () => { runButton(b.action, id); } }));
        if (own.length && rowItems.length) own.push({ separator: true });
        rowItems.unshift(...own);
      }
      let items = rowItems;
      const fb = event && fallback();
      if (fb && typeof fb.buildSelectionOrTargetItems === 'function') {
        const pin = !message.deleted && !c.direct && !inThread ? pinItem(message, c) : null;
        const sel = fb.buildSelectionOrTargetItems({
          event, doc: row.ownerDocument,
          copyText: (text) => { void writeClip(text, jt('team.conv.copied', 'Copied')); },
          copyWithSource: message.deleted ? null : (text) => { void copyWithSource(id, text); },
          pinSelection: pin && !pin.disabled ? (text) => pinItem(message, c, text).action() : null,
          rowItems,
        });
        if (sel && sel.length) items = sel;
      }
      if (!items.length) return;
      const more = row.querySelector('[data-team-msg-action="more"]');
      const anchor = more || row;
      const doc = row.ownerDocument;
      const close = () => { if (menuOpen) menu.hide(); };
      const gone = new (doc.defaultView.MutationObserver)(() => { if (!row.isConnected) close(); });
      gone.observe(root, { childList: true, subtree: true });
      root.addEventListener('scroll', close, true);
      menuOpen = true;
      anchor.setAttribute('aria-expanded', 'true');
      menu.show({ ...(point ? { anchorX: point.x, anchorY: point.y } : { anchorEl: anchor }), rootEl: anchor, restoreFocusTo: row, className: 'team-msg-menu',
        ariaLabel: jt('team.acts.label', 'Message actions'), items,
        onHide: () => { menuOpen = false; gone.disconnect(); root.removeEventListener('scroll', close, true); if (anchor.isConnected) anchor.setAttribute('aria-expanded', 'false'); } });
      const shown = doc.querySelector('.team-msg-menu');
      const win = row.ownerDocument.defaultView; // measured mid-entrance the menu reads short: clamp again by its laid-out height
      if (shown && parseFloat(shown.style.top) + shown.offsetHeight > win.innerHeight - 4) shown.style.top = Math.max(0, win.innerHeight - shown.offsetHeight - 4) + 'px';
      for (const item of items) { const el = shown && item.shortcutHint && item.value ? shown.querySelector('[data-value="' + item.value + '"]') : null; if (!el) continue; el.setAttribute('aria-keyshortcuts', item.shortcutKeys || item.shortcutHint); const hint = el.querySelector('.inv-context-menu-shortcut'); if (hint) hint.setAttribute('aria-hidden', 'true'); }
    }

    // D2 A: right-clicking a message opens either the selection/link/code menu (with Message actions submenu) or the row menu.
    function onContextMenu(event) {
      const target = event.target;
      const row = target && target.closest ? target.closest('.team-msg[data-message-id]') : null;
      if (!row || !root.contains(row) || event.defaultPrevented) return;
      if (target.closest('.team-edit, .team-pop, textarea, input, select, [contenteditable="true"], [contenteditable=""]') || target.isContentEditable === true) return;
      event.preventDefault();
      openMenu(row, { whole: true, point: { x: event.clientX, y: event.clientY }, event });
    }

    function onClick(event) {
      if (receipts.onHistClick(event, root, messageOf)) return;
      const target = event.target && event.target.closest ? event.target.closest('[data-team-msg-action]') : null;
      if (!target || target.disabled || !root.contains(target)) return;
      const row = target.closest('.team-msg');
      const id = row && row.dataset.messageId;
      switch (target.dataset.teamMsgAction) {
        case 'more': openMenu(row); return;
        case 'reply':
        case 'copy-link': if (id) runButton(target.dataset.teamMsgAction, id); return;
        case 'thread': if (id) openThread(id); return;
        case 'react': if (id) void marks.react(messageOf(id), target.dataset.emoji); return;
        case 'react-pick':
        case 'react-add': if (id) marks.openPicker(messageOf(id), target); return;
        case 'versions': if (id) receipts.toggleVersions(messageOf(id), target); return;
        case 'seen': if (id) receipts.openSeen(messageOf(id), target); return;
        case 'edit-save': void saveEdit(); return;
        case 'edit-cancel': closeEdit(); return;
        case 'retry':
        case 'discard': void outboxAction(target.dataset.teamMsgAction, target.dataset.entryId); return;
        default:
      }
    }

    function onInput(event) {
      if (event.target && event.target.classList && event.target.classList.contains('team-edit__input')) syncSave(event.target);
    }

    function onKeydown(event) {
      const target = event.target;
      if (target && target.classList && target.classList.contains('team-edit__input')) {
        if (chatWrites.isCloseKey(event)) { event.preventDefault(); closeEdit(); return; }
        if (chatWrites.isPlainEnter(event)) { event.preventDefault(); void saveEdit(); }
        return;
      }
      if (event.key === 'Escape') {
        if (!chatWrites.isCloseKey(event) || menuOpen) return;
        if (pops.isOpen()) { event.preventDefault(); pops.close(); return; }
        if (receipts.onHistEscape(event)) return;
        if (editing) { event.preventDefault(); closeEdit(); }
        return;
      }
      const row = target && target.classList && target.classList.contains('team-msg') && target.dataset.messageId ? target : null;
      if (!row || menuOpen || isTextField(target) || event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) { event.preventDefault(); openMenu(row, { whole: true }); return; }
      if (event.shiftKey) return;
      if (event.key === 'e' || event.key === 'E') { if (openEdit(row.dataset.messageId)) event.preventDefault(); return; }
      if (event.key === 'r' || event.key === 'R') { if (openThread(row.dataset.messageId)) event.preventDefault(); return; }
      if (event.key === 'l' || event.key === 'L') { const message = messageOf(row.dataset.messageId); if (message && !message.deleted) { event.preventDefault(); void copyLink(message.id); } return; }
      if (event.key === 'p' || event.key === 'P') { const message = messageOf(row.dataset.messageId); if (message && !message.deleted) { event.preventDefault(); void marks.pin(message); } return; }
      if (event.key === 'Delete') { event.preventDefault(); askDelete(row.dataset.messageId); }
    }

    const listeners = Object.entries({ click: onClick, keydown: onKeydown, input: onInput, contextmenu: onContextMenu });
    for (const [type, handler] of listeners) root.addEventListener(type, handler);

    return {
      parts, pendingParts, editLast, backToEdit,
      dispose() {
        disposed = true;
        confirm = null;
        modal.dispose();
        offChat?.();
        for (const [type, handler] of listeners) root.removeEventListener(type, handler);
        if (menuOpen) { const menu = menuApi(); if (menu && typeof menu.hide === 'function') menu.hide({ restoreFocus: false }); }
        if (copied) { clearTimeout(copied.timer); copied.el.remove(); copied = null; }
        decisions.dispose(); tickets.dispose();
        pins.dispose();
        marks.dispose();
        receipts.dispose();
        for (const el of root.querySelectorAll('.team-inline-hist')) el.remove();
        if (!pop) pops.dispose();
        notes.clear();
        asking.clear();
      },
    };
  }

  return { createActions, buildQuote };
});
