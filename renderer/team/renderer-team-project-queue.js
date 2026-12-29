/* Team tab: the team-chat parts of a shared conversation (row 223 Phase 1, C7 to C9; it replaced row 171's local send queue).
 * - `nextUpHtml` and `createNextUp`: the Next up tray (D2 A), the host's shared queue of asks that wait for Jenny's turn to end, one soft tray
 *   above the box: its title and note, then one line per ask (position, who asked, the first line of the ask), with Edit for
 *   its author and Cancel for its author or a project admin. Hidden when nothing waits. An ask being edited holds the #team
 *   edit field in its line (Escape or Cancel closes it).
 * - `gpuWaitText`: where the running turn waits for a shared GPU, in words.
 * - `createReactions`: #team's reaction chips and picker on a teammate's message.
 * - `createTyping`: who else is typing (`team_conv_typing`, shown for 6 s as #team's typing line, with #team's words) and this
 *   member's own typing, sent at most once every 3 s.
 * - `createStaged`: files for Jenny (#team's file dialog `chatAttachPick`, then `conversationAttach`), drawn as #team's chips
 *   (a picture with its thumbnail), kept by #team's attach module (renderer-team-attach.js `createHeld`: the same states, upload queue and
 *   hour's expiry) outside the view, per team and chat (row 223 L74): closing the view keeps them, sent, removed, a deleted chat
 *   or a team let go ends them. A staged file is bound to this device and goes only with the next ask (`attachment_ids`). Only PNG,
 *   JPEG, WebP and plain text are taken; anything else is refused on its chip before an upload. Composer spec C3: `intake` takes
 *   files pasted into the box's field or dropped on the conversation through the same rules (#team's `.team-drop` overlay and depth
 *   count); a file past the eighth is counted and said under the chips, as the picker's room refuses it.
 * Lazy with the Team tab. Host text is escaped where it enters markup; a refusal is `uploadErrorText`'s sentence. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-attach'), require('./renderer-team-project-column'));
    return;
  }
  root.rendererTeamProjectQueue = factory(root.rendererTeamAttach, root.rendererTeamProjectColumn);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (attach, column) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  let nodeButton;
  const actionButton = (o) => ((globalThis.inventory || 0).actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);

  const QUEUE_MAX = 8; // the host's LIMITS.QUEUE_MAX (exported as QUEUE_MAX)
  const TYPING_MS = 6_000; // #team's typing line (renderer-team-chat-store.js)
  const TYPING_EVERY_MS = 3_000;
  const FILES_MAX = 8;
  const TEXT_MAX = 1_000_000;
  const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'text/plain']);
  const LINE_MAX = 200;
  const QUESTION_MAX = 16_000; // a queued ask (16,000 code points: services/team/ipc-methods.js, the host's LIMITS.MESSAGE_MAX_CHARS), exported as QUEUE_PROMPT_MAX
  const GONE = new Set(['attachment_not_owned', 'attachment_resolution_failed']); // the host no longer holds a staged upload
  const str = (v) => (typeof v === 'string' ? v : '');

  // ------------------------------------------------------------ Next up

  // An ask's first line, with an ellipsis when there is more (`plain` adds its own when it cuts the line).
  function firstLine(text) {
    const lines = str(text).split('\n').map((l) => l.trim()).filter(Boolean);
    const first = column.plain(lines[0] || '', LINE_MAX);
    return lines.length > 1 && !first.endsWith('…') ? first + '…' : first;
  }

  function editRow(id, n, edit, btn) {
    return '<li class="team-next__row" data-queue-id="' + escapeHtml(id) + '"><span class="team-next__n">' + n + '</span><div class="team-edit team-next__edit">'
      + '<textarea class="team-edit__input" rows="2" dir="auto" spellcheck="true" maxlength="' + QUESTION_MAX + '" data-queue-edit="' + escapeHtml(id) + '" aria-label="' + escapeHtml(jt('team.next.editLabel', 'Edit your question')) + '"'
      + (edit.busy ? ' disabled' : '') + '></textarea><div class="team-edit__bar"><span class="team-edit__hint">' + escapeHtml(jt('team.actions.editHint', 'Enter to send · Esc to cancel')) + '</span>'
      + btn('queue-edit-cancel', jt('team.projects.cancel', 'Cancel'), jt('team.next.editCancel', 'Stop editing this question'), jt('team.next.editCancel', 'Stop editing this question'), edit.busy)
      + actionButton({ label: jt('team.next.save', 'Save'), variant: 'primary', size: 'sm', title: jt('team.next.save', 'Save'), disabled: edit.busy, dataset: { 'project-action': 'queue-edit-save', 'queue-id': id } })
      + '</div>' + (edit.note ? '<p class="team-set-note" role="status" dir="auto">' + escapeHtml(edit.note) + '</p>' : '') + '</div></li>';
  }

  // `o`: { queue (the snapshot's), me, admin (a project admin), nameOf(id), editing ({ id, value, busy, note } or null), busy (a Set of queue ids out) }.
  function nextUpHtml(o) {
    const list = Array.isArray(o.queue) ? o.queue.filter((e) => e && typeof e.queue_id === 'string').slice(0, QUEUE_MAX) : [];
    if (!list.length) return '';
    const rows = list.map((e, i) => {
      const id = e.queue_id;
      const mine = e.member_id === o.me;
      const name = column.clean(o.nameOf(e.member_id), 64) || jt('team.chat.formerMember', 'Former member');
      const who = mine ? jt('team.next.you', '{name} (you)', { name }) : name;
      const n = Number.isSafeInteger(e.position) && e.position > 0 ? e.position : i + 1;
      const busy = Boolean(o.busy && o.busy.has(id));
      const btn = (action, label, aria, title, off = busy) => actionButton({ label, variant: 'ghost', size: 'sm', className: 'team-foot-btn', ariaLabel: aria, title, disabled: off,
        dataset: { 'project-action': action, 'queue-id': id } });
      if (mine && o.editing && o.editing.id === id) return editRow(id, n, o.editing, btn);
      const acts = (mine ? btn('queue-edit', jt('team.queue.edit', 'Edit'), jt('team.next.editAria', 'Edit question {n}', { n }), jt('team.next.editTitle', 'Edit your question')) : '')
        + (mine || o.admin ? btn('queue-cancel', jt('team.projects.cancel', 'Cancel'), jt('team.next.cancelAria', 'Cancel question {n}', { n }), jt('team.next.cancelTitle', 'Take this question out of Next up. Jenny will not answer it.')) : '');
      return '<li class="team-next__row" data-queue-id="' + escapeHtml(id) + '"><span class="team-next__n">' + n + '</span><span class="team-next__who" dir="auto">' + escapeHtml(who) + '</span>'
        + '<span class="team-next__text" dir="auto" title="' + escapeHtml(column.plain(e.prompt, 600)) + '">' + escapeHtml(firstLine(e.prompt)) + '</span>'
        + (acts ? '<span class="team-next__acts">' + acts + '</span>' : '') + '</li>';
    }).join('');
    return '<section class="team-next" aria-label="' + escapeHtml(jt('team.next.label', 'Next up for Jenny')) + '"><div class="team-next__head"><span class="team-next__title">' + escapeHtml(jt('team.next.title', 'Next up')) + '</span>'
      + '<span class="team-next__note">' + escapeHtml(jt('team.next.note', 'Jenny answers these in order when her turn ends')) + '</span></div><ol class="team-next__list">' + rows + '</ol></section>';
  }

  // One conversation's Next up: the tray, Edit in its line (Escape or Cancel closes it, Enter or Save sends it), Cancel. `o`:
  // { queue() (the snapshot's), me(), admin(), nameOf(id), call(method, payload) (null once the view went), errorText(error),
  // host() (the tray's slot), redraw() (the box), focusBox(), say(text) (a refusal, said in the box) }.
  function createNextUp(o) {
    let editing = null; // { id, value, busy, note }
    const busy = new Set();
    const asked = new Map(); // queue id -> whether a snapshot listed it yet: this member's asks, until one leaves the queue to start
    let built = null; // { queue, sig, html }: the tray as last built (a keystroke in the box draws the box, not the tray again)
    const entry = (id) => (Array.isArray(o.queue()) ? o.queue() : []).find((e) => e && e.queue_id === id);
    const field = () => o.host().querySelector('[data-queue-edit]');
    const isField = (event) => Boolean(editing && event.target && event.target.matches && event.target.matches('[data-queue-edit]'));
    function close() {
      const id = editing && editing.id;
      editing = null;
      o.redraw();
      const back = id ? Array.from(o.host().querySelectorAll('[data-project-action="queue-edit"]')).find((b) => b.dataset.queueId === id) : null;
      if (back) back.focus(); else o.focusBox();
    }
    async function save() {
      const e = editing;
      if (!e || e.busy) return;
      const prompt = e.value.trim();
      if (!prompt || prompt.length > QUESTION_MAX) { e.note = prompt ? jt('team.conv.tooLong', 'That message is too long to send.') : jt('team.actions.editEmpty', 'Write the question first.'); o.redraw(); return; }
      Object.assign(e, { busy: true, note: '' });
      o.redraw();
      const answer = await o.call('conversationQueueEdit', { queue_id: e.id, prompt });
      if (!answer || editing !== e) return;
      if (answer.ok) { close(); return; }
      Object.assign(e, { busy: false, note: o.errorText(answer.error) });
      o.redraw();
    }
    async function cancel(id) {
      if (busy.has(id)) return;
      busy.add(id);
      o.redraw();
      const answer = await o.call('conversationQueueRemove', { queue_id: id });
      if (!answer) return;
      busy.delete(id);
      if (!answer.ok) o.say(o.errorText(answer.error)); else asked.delete(id);
      o.redraw();
    }
    return {
      // Built when the queue, the viewer, the role, a name, an edit or a call out changed; else the last markup.
      html() {
        const queue = o.queue();
        const list = Array.isArray(queue) ? queue : [];
        const sig = [o.me(), o.admin() ? 1 : 0, editing ? [editing.id, editing.busy, editing.note].join('|') : '', [...busy].join(','), list.map((e) => (e ? o.nameOf(e.member_id) : '')).join('\u0001')].join('\u0002');
        if (!built || built.queue !== queue || built.sig !== sig) built = { queue, sig, html: nextUpHtml({ queue, me: o.me(), admin: o.admin(), nameOf: o.nameOf, editing, busy }) };
        return built.html;
      },
      // An ask this member just queued (the send's answer): `taken` tells when it leaves the queue to start.
      mine(id) { if (typeof id !== 'string') return; asked.delete(id); asked.set(id, false); while (asked.size > QUEUE_MAX) asked.delete(asked.keys().next().value); },
      // The tray was written again: an ask being edited gets back what was typed.
      written() { const f = editing ? field() : null; if (f) f.value = editing.value; },
      // A new snapshot: an ask being edited that left Next up (answered, cancelled) closes its field.
      // Answers whether one of this member's queued asks left the queue (after a snapshot listed it) without being cancelled or dropped: it started.
      taken() {
        if (editing && !entry(editing.id)) editing = null;
        const here = new Set((Array.isArray(o.queue()) ? o.queue() : []).map((e) => e && e.queue_id));
        let started = false;
        for (const [id, seen] of [...asked]) { if (here.has(id)) asked.set(id, true); else if (seen) { asked.delete(id); started = true; } }
        return started;
      },
      // Asks the host took off at their turn (they could not start): the viewer's own is said, with its first line.
      dropped(ids) {
        for (const id of ids) asked.delete(id);
        const mine = (o.queue() || []).find((e) => ids.includes(e.queue_id) && e.member_id === o.me());
        if (mine) o.say(jt('team.next.dropped', 'Your question “{text}” could not start, so it left Next up.', { text: firstLine(mine.prompt) }));
      },
      // An ask that would wait in Next up is held to the host's 16,000 characters; a direct ask may be longer.
      waitsTooLong: (text) => [...String(text)].length > QUESTION_MAX,
      tooLongText: () => jt('team.next.tooLong', 'While Jenny is busy, a question can be at most 16,000 characters. Shorten it, or ask when she is done.'),
      click(action, id) {
        if (action === 'queue-edit') {
          const e = entry(id);
          if (!e) return;
          editing = { id, value: str(e.prompt), busy: false, note: '' };
          o.redraw();
          const f = field();
          if (f) f.focus();
        } else if (action === 'queue-edit-cancel') close();
        else if (action === 'queue-edit-save') void save();
        else if (action === 'queue-cancel') void cancel(id);
      },
      input(event) { if (!isField(event)) return false; editing.value = event.target.value; return true; },
      key(event) {
        if (!isField(event)) return false;
        if (event.key === 'Escape' || event.key === 'Esc') { event.preventDefault(); event.stopPropagation(); if (!editing.busy) close(); } else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); void save(); }
        return true;
      },
    };
  }

  // Where the running turn waits for a shared GPU (`gpu_wait`: { position, member_id }), in words, or ''.
  function gpuWaitText(g, nameOf) {
    if (!g || !Number.isSafeInteger(g.position) || g.position < 1) return '';
    const name = typeof g.member_id === 'string' && g.member_id ? column.clean(nameOf(g.member_id), 64) : '';
    return name ? jt('team.conv.gpuQueuedOn', 'Queued #{position} on {name}’s PC', { position: g.position, name }) : jt('team.conv.gpuQueued', 'Queued #{position}', { position: g.position });
  }

  // ------------------------------------------------------------ reactions

  function lazy(global, file) { if (globalThis[global]) return globalThis[global]; try { return require(file); } catch (_error) { return null; } }
  const NO_MARKS = { parts: () => ({ chips: '', pin: '', note: '', sig: '' }), smileyHtml: () => '', react() {}, openPicker: () => false, dispose() {} };
  // #team's reaction chips, smiley and picker (renderer-team-marks.js, renderer-team-pop.js) on a teammate's message; without
  // them it shows none. `o`: { root, host (the picker's), teamId, sessionId, ctx() (marks' { me, canWrite, online, nameOf }),
  // seq() (the snapshot count, a record's `rev`: a press is dropped from the overlay once the snapshot after it lands),
  // messageOf(id), react(messageId, key, on) (conversationMessageReact's answer), redraw() }.
  function createReactions(o) {
    const marksModule = lazy('rendererTeamMarks', './renderer-team-marks');
    const popModule = lazy('rendererTeamPop', './renderer-team-pop');
    const picker = marksModule && popModule ? popModule.createPop({ host: o.host }) : null;
    const chat = () => { const m = lazy('rendererTeamChatStore', './renderer-team-chat-store'); return m && typeof m.getChatStore === 'function' ? m.getChatStore() : null; };
    const rowOf = (id) => Array.from(o.root.querySelectorAll('.team-msg[data-message-id]')).find((el) => el.dataset.messageId === id) || null;
    const marks = picker ? marksModule.createMarks({ chat: { emoji: (id) => { const store = chat(); return store ? store.emoji(id) : null; }, channel: () => null }, teamId: o.teamId,
      channelId: o.sessionId, ctx: o.ctx, redraw: o.redraw, messageOf: o.messageOf, rowOf, pop: picker,
      writes: { call: async (method, p) => {
        if (method !== 'chatReact') return { ok: false, error: { reason: 'team_request_invalid' } };
        const at = o.seq();
        const answer = await o.react(p.message_id, p.emoji, p.on);
        return answer && answer.ok ? { ...answer, rev: at + 1 } : answer;
      } } }) : NO_MARKS;
    return {
      // A teammate message's { chips, facts, note, sig, smiley } for its row.
      of(message) { const c = o.ctx(); return { ...marks.parts({ ...message, rev: o.seq() }, c), smiley: marks.smileyHtml(c) }; },
      picker(messageId, anchor) { const m = o.messageOf(messageId); if (m) marks.openPicker(m, anchor); },
      // A chip, the add chip or the smiley pressed in a row: true when it was one of them.
      click(el) {
        const row = el.closest('.team-msg[data-message-id]');
        const message = row ? o.messageOf(row.dataset.messageId) : null;
        const kind = el.dataset.teamMsgAction;
        if (!message) return false;
        if (kind === 'react') { void marks.react(message, el.dataset.emoji); return true; }
        if (kind === 'react-pick' || kind === 'react-add') { marks.openPicker(message, el); return true; }
        return false;
      },
      dispose() { marks.dispose(); if (picker) picker.dispose(); },
    };
  }

  // ------------------------------------------------------------ typing

  // #team's words (renderer-team-composer.js `typingText`, used when that module exports it), each name isolated.
  function typingText(names) {
    const composer = lazy('rendererTeamComposer', './renderer-team-composer');
    if (composer && typeof composer.typingText === 'function') return composer.typingText(names);
    const shown = names.map((name) => '⁨' + name + '⁩');
    if (!shown.length) return '';
    if (shown.length === 1) return jt('team.typing.one', '{name} is typing', { name: shown[0] });
    if (shown.length === 2) return jt('team.typing.two', '{first} and {second} are typing', { first: shown[0], second: shown[1] });
    return jt('team.typing.many', 'Several people are typing');
  }

  // `send()`: conversationTyping; `changed()`: the line's words changed.
  function createTyping({ timers, clock, me, send, changed }) {
    const until = new Map(); // member id -> when the hint ends
    let timer = null;
    let sentAt = -Infinity;
    let stopped = false;
    function arm() {
      if (timer !== null) timers.clear(timer);
      timer = null;
      if (stopped || !until.size) return;
      const next = Math.min(...until.values());
      timer = timers.set(() => { timer = null; expire(); }, Math.max(0, next - clock()));
    }
    function expire() {
      const now = clock();
      let gone = false;
      for (const [id, at] of [...until]) if (at <= now) { until.delete(id); gone = true; }
      arm();
      if (gone) changed();
    }
    return {
      heard(memberId) {
        if (stopped || typeof memberId !== 'string' || memberId === me()) return;
        const fresh = !until.has(memberId);
        until.set(memberId, clock() + TYPING_MS);
        arm();
        if (fresh) changed();
      },
      // A member whose message landed has stopped typing.
      done(memberId) { if (until.delete(memberId)) { arm(); changed(); } },
      text: (nameOf) => typingText([...until.keys()].map((id) => column.clean(nameOf(id), 64)).filter(Boolean)),
      // This member typed: true when the hint went out (at most once every 3 s).
      typed() {
        const now = clock();
        if (stopped || now - sentAt < TYPING_EVERY_MS) return false;
        sentAt = now;
        void send();
        return true;
      },
      armed: () => timer !== null,
      stop() { stopped = true; until.clear(); if (timer !== null) timers.clear(timer); timer = null; },
    };
  }

  // ------------------------------------------------------------ files for Jenny

  let seq = 0;
  // `pick(room)`: #team's file dialog (`chatAttachPick`), its answer; `upload({ upload_id, name, type, bytes })`: conversationAttach;
  // `cancel(uploadId)`: conversationAttachCancel; `changed()`: the tray and the box's buttons changed. With a `teamId` and a chat
  // `key` the list is kept outside the view (`stop` leaves it, an upload under way finishes into the next view of that chat);
  // without a key it is this view's alone and `stop` ends it. `discard()` ends a kept list (the chat was deleted).
  function createStaged({ pick, upload, cancel, changed, teamId = '', key = '' }) {
    const route = { upload, cancel,
      refuse: (type, size) => (!TYPES.has(type) ? 'mime_type_unsupported' : type === 'text/plain' && size > TEXT_MAX ? 'attachment_size_limit' : '') };
    const held = attach.createHeld({ teamId, id: key || '~' + (seq += 1), route, onChange: changed });
    let picking = false;
    let stopped = false;
    let notAdded = 0; // files past the eighth in the last add
    const list = () => held.files();
    // `items`: [{ name, type, size, bytes? , blob? }] (a pasted or dropped File is the blob); at most eight in all, the rest counted.
    function add(items) {
      const room = Math.max(0, FILES_MAX - list().length);
      notAdded = Math.max(0, items.length - room);
      held.add(items.slice(0, room).map((item) => ({ name: str(item.name), type: str(item.type).toLowerCase(), size: Number(item.size) || (item.bytes ? item.bytes.byteLength : 0), bytes: item.bytes || null, blob: item.blob || null })));
      if (notAdded && !room) changed();
    }
    const fromFiles = (files) => Array.from(files || []).filter(Boolean).map((file) => ({ name: file.name, type: file.type, size: file.size, blob: file }));
    function discard() { stopped = true; held.discard(); changed(); }

    // C3: paste into `o.field` and drop on `o.host` (the overlay drawn in `o.overlay`; drags inside `o.skip`, the side column, are not
    // this box's). `o.ready()` is whether files may be taken now (a writer, not the Board); `o.online()`; `o.offline()` says why not.
    // Text paste is left alone. Answers { dispose } (every listener off, the overlay gone).
    function intake(o) {
      const doc = o.host.ownerDocument;
      let depth = 0;
      let overlay = null;
      const hasFiles = (event) => { const types = event.dataTransfer && event.dataTransfer.types; return Boolean(types && Array.prototype.indexOf.call(types, 'Files') >= 0); };
      const ours = (event) => hasFiles(event) && o.ready() && !(o.skip && o.skip.contains(event.target));
      function show(on) {
        if (!on) { if (overlay) overlay.remove(); overlay = null; return; }
        if (!overlay) { overlay = doc.createElement('div'); overlay.className = 'team-drop'; overlay.setAttribute('aria-hidden', 'true'); o.overlay.appendChild(overlay); }
        const online = o.online();
        overlay.dataset.blocked = String(!online);
        overlay.innerHTML = '<div class="team-drop__words"><strong>' + escapeHtml(online ? jt('team.conv.dropTitle', 'Drop to give these files to Jenny') : jt('team.attach.dropOffline', 'Files need the team online')) + '</strong>'
          + (online ? '<span>' + escapeHtml(jt('team.conv.dropLine', 'PNG, JPEG, WebP or text, up to 8 files. They go with your next Ask Jenny.')) + '</span>' : '') + '</div>';
      }
      function take(files) { if (!o.online()) { o.offline(); return; } if (!stopped) add(fromFiles(files)); }
      const on = {
        dragenter: (event) => { if (!ours(event)) return; event.preventDefault(); depth += 1; if (depth === 1) show(true); },
        dragover: (event) => { if (!ours(event)) return; event.preventDefault(); event.dataTransfer.dropEffect = o.online() ? 'copy' : 'none'; },
        dragleave: (event) => { if (!ours(event)) return; depth = Math.max(0, depth - 1); if (!depth) show(false); },
        drop: (event) => { if (!ours(event)) return; event.preventDefault(); depth = 0; show(false); take(event.dataTransfer.files); },
      };
      const onPaste = (event) => {
        const files = event.clipboardData && event.clipboardData.files ? Array.from(event.clipboardData.files) : [];
        if (event.target !== o.field || !files.length || !o.ready()) return; // pasted text stays text
        const text = typeof event.clipboardData.getData === 'function' ? event.clipboardData.getData('text/plain') : '';
        if (text.trim()) return; // text with a picture of it (cells from a spreadsheet, a page): the text is what was meant
        event.preventDefault();
        take(files);
      };
      for (const [type, fn] of Object.entries(on)) o.host.addEventListener(type, fn);
      o.field.addEventListener('paste', onPaste);
      return { dispose() { for (const [type, fn] of Object.entries(on)) o.host.removeEventListener(type, fn); o.field.removeEventListener('paste', onPaste); show(false); depth = 0; } };
    }
    return {
      // #team's file dialog; what it answers is added (at most eight in all).
      async pick() {
        if (picking || stopped || list().length >= FILES_MAX) return;
        picking = true;
        try {
          const answer = await pick(Math.max(1, FILES_MAX - list().length));
          if (stopped || !answer || !answer.ok || !Array.isArray(answer.files)) return;
          add(answer.files.map((f) => ({ name: f.name, type: f.type, size: f.size, bytes: f.bytes ? new Uint8Array(f.bytes) : null })));
        } finally { picking = false; }
      },
      add, intake,
      remove(uploadId) { notAdded = 0; held.remove(uploadId); changed(); },
      markUp(uploadId, control) { held.markUp(uploadId, control, 'project-action'); },
      startOver(uploadId, control) { held.startOver(uploadId, control, 'project-action'); },
      count: () => list().length,
      // Why an ask cannot carry them yet, or '' (#team's words).
      blockReason() {
        const waiting = list().filter((f) => f.state === 'uploading' || f.state === 'waiting').length;
        if (waiting) return jtn('team.attach.blockWaiting', waiting, {}, 'Waiting for {count} file to finish uploading', 'Waiting for {count} files to finish uploading');
        return list().some((f) => f.state === 'failed' || f.state === 'expired') ? jt('team.next.filesFailed', 'Remove the files that did not upload') : '';
      },
      ids: () => held.ids(),
      release: () => held.release(),
      // After an ask: the files it carried go; one added while it was out stays.
      clearSent(ids) { notAdded = 0; held.clearSent(ids); changed(); },
      // The host refused an ask because it no longer holds a staged upload: the uploaded files are gone from the list.
      refused(error) {
        if (!error || !GONE.has(error.reason)) return false;
        for (const f of list().filter((one) => one.state === 'ready')) held.remove(f.uploadId);
        changed();
        return true;
      },
      trayHtml: () => (list().length ? '<div class="attachment-tray team-staged" role="group" aria-label="' + escapeHtml(jt('team.next.filesLabel', 'Files for Jenny')) + '">'
        + list().map((f) => attach.chipHtml(f, { attr: 'project-action', retry: false, markUp: true })).join('') + '</div>'
        + (notAdded ? '<p class="team-staged__note" role="status">' + escapeHtml(jtn('team.attach.notAdded', notAdded, {}, 'A message can carry up to 8 files. {count} was not added.', 'A message can carry up to 8 files. {count} were not added.')) + '</p>' : '') : ''),
      // The view closed: a kept list stays (nothing is cancelled); an unkept one ends.
      stop() { stopped = true; if (key) held.detach(); else held.discard(); },
      discard,
    };
  }

  return { nextUpHtml, firstLine, createNextUp, gpuWaitText, createReactions, typingText, createTyping, createStaged, QUEUE_MAX, QUEUE_PROMPT_MAX: QUESTION_MAX, TYPING_MS, TYPING_EVERY_MS };
});
