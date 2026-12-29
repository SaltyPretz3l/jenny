/* Team tab: one shared conversation's side-threads (row 223 Phase 2, C3): human-only replies hung off one row of the main
 * timeline (a teammate's message or a prompt, a Jenny turn, a plan, an approval). The host keeps them apart and never shows
 * them to Jenny; the only way in is a member bringing an excerpt into the main box.
 * - `createThreadCounts`: each thread's reply count and last reply, from the snapshot's `threads` and `team_conv_thread_changed`.
 *   The conversation owns one and hands it to its rows and to the panel.
 * - `excerpt` (renderer-team-thread-parts.js, re-exported): the text Bring into chat puts in the main box: a header naming the root, then
 *   every reply that is not deleted behind "> " with its author's name, the newest kept when they do not all fit in 4,000 characters.
 * - `createThreadPanel`: the Thread tab of the conversation's column. With no thread picked it lists the threads, newest reply
 *   first; with one open it shows what the thread hangs from, the one rule (Jenny does not read threads), the replies as #team's
 *   rows (renderer-team-message-row.js `rowInnerHtml`: name with its "{name} · {role}" tooltip, time, Markdown, reactions,
 *   "edited" with the earlier versions it already holds, the deleted line), then for a writer the bring-in bar and the reply box,
 *   for a reader the locked line. The author edits and deletes their own reply (More, or a right-click); any writer reacts
 *   (#team's chips and picker, renderer-team-project-queue.js `createReactions`, handed in).
 * Row 223 closeout: a reply can @mention a teammate (the Project Chat box's picker on the reply box, `o.people`; the ids go with the
 * post as `mentions`, a reply's own `mentions` go to `o.markdown(text, mentions)`); the thread's replies this PC has not read
 * (`o.marks`, renderer-team-thread-marks.js) show on the list's entries and as one "New" line above the first of them when it is
 * opened; and the reply box is never replaced while an IME composition is under way (the redraw waits for it to end).
 * Row 223 L73 and L74.2: a reply may carry up to 4 files (the reply box's Attach and chips, `o.stage`: the Project Chat box's staging calls, in
 * renderer-team-thread-parts.js `createReplyFiles`; `attachment_ids` go with the post only when there are some, the chips go on ok and stay
 * on a refusal) and a reply's files are drawn under its text by `o.files` (renderer-team-project-attachments.js, the conversation's one).
 * Threads are human-only: no @Jenny, no Ask Jenny. The panel reads and writes only through `o.call`
 * and listens on its own host only. Host text is untrusted: names, words and errors are escaped, a reply's text reaches the
 * page only through `o.markdown`, ids are escaped where they enter attributes. Lazy with the Team tab. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-message-row'), require('./renderer-team-project-timeline'), require('./renderer-team-thread-parts'), require('./renderer-team-chat-writes'), require('./renderer-team-thread-marks'));
    return;
  }
  root.rendererTeamProjectThread = factory(root.rendererTeamMessageRow, root.rendererTeamProjectTimeline, root.rendererTeamThreadParts, root.rendererTeamChatWrites, root.rendererTeamThreadMarks);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (row, tl, parts, writes, marks) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  let nodeButton;
  const actionButton = (o) => ((globalThis.inventory || 0).actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);
  // Row 271: which replies arrived live (renderer-team-motion.js, resolved when used).
  const motion = () => globalThis.rendererTeamMotion || (typeof require === 'function' ? require('./renderer-team-motion') : null);
  const menuApi = () => (globalThis.inventory && globalThis.inventory.contextMenu) || globalThis.inventoryContextMenu || null;

  const TEXT_MAX = 16_000; // a reply, in code points (the host's rule)
  const MENTIONS_MAX = 16; // the host's rule
  // Keep only editable fields and open popovers for their own text-field menu; links, code blocks and selections use D2 A.
  const KEEP_BROWSER_MENU = '.team-edit, .team-pop, textarea, input, select, [contenteditable="true"], [contenteditable=""]';
  const str = (v) => (typeof v === 'string' ? v : '');
  const when = (v) => (typeof v === 'string' || typeof v === 'number' ? v : null);

  // ------------------------------------------------------------ counts

  function createThreadCounts() {
    const map = new Map(); // root id -> { root_id, root_kind, reply_count, last_reply_at }
    const valid = (t) => Boolean(t && typeof t.root_id === 'string' && t.root_id && Number.isSafeInteger(t.reply_count) && t.reply_count >= 0);
    const entryOf = (t) => ({ root_id: t.root_id, root_kind: str(t.root_kind), reply_count: t.reply_count, last_reply_at: when(t.last_reply_at) });
    return {
      set(list) {
        map.clear();
        for (const t of Array.isArray(list) ? list : []) if (valid(t)) map.set(t.root_id, entryOf(t));
      },
      apply(event) {
        if (!valid(event)) return false;
        const next = entryOf(event);
        const was = map.get(next.root_id);
        if (was && was.root_kind === next.root_kind && was.reply_count === next.reply_count && was.last_reply_at === next.last_reply_at) return false;
        map.set(next.root_id, next);
        return true;
      },
      of(rootId) { const e = map.get(rootId); return e ? { reply_count: e.reply_count, last_reply_at: e.last_reply_at } : null; },
      // Threads with replies, newest last reply first (one with no time last).
      list() {
        return [...map.values()].filter((e) => e.reply_count > 0).map((e) => ({ entry: { ...e }, at: row.toMs(e.last_reply_at) }))
          .sort((a, b) => b.at - a.at).map((x) => x.entry); // no time is 0: last
      },
    };
  }

  // ------------------------------------------------------------ the panel's words

  const onWords = (info) => (info ? jt('team.thread.on', 'Thread on {what}', { what: str(info.what) }) : jt('team.thread.onEarlier', 'Thread on an earlier message'));
  const replyShape = (r) => (r && typeof r.id === 'string' && r.id ? r : null);
  const mentionsOf = (r) => (Array.isArray(r.mentions) ? r.mentions.filter((id) => typeof id === 'string').slice(0, MENTIONS_MAX) : []);

  // ------------------------------------------------------------ the panel

  // `o`: { host, doc, call(method, payload) (null once the view went), counts, me(), mayWrite(), online(), nameOf(id), roleOf(id),
  // timeText(value), markdown(text, mentions), errorText(error), rootInfo(rootId, rootKind) ({ what, text } or null), onShow(rootId, rootKind)
  // (none: no Show in chat), onBring(text), createReactions (or null), people() (the @ list's { id, name }; none: no @), marks ({ seen(rootId) (replies read),
  // fresh(rootId, summary) (replies not read) } or none), files ({ html(ownerKey, attachments), hydrate(rootEl) } or none), stage ({ teamId, key, pick, upload, cancel } or none) }.
  function createThreadPanel(o) {
    const doc = o.doc || o.host.ownerDocument;
    const el = doc.createElement('div');
    o.host.appendChild(el);
    const st = { disposed: false, root: null, thread: null, rev: -1, expect: -1, phase: 'list', error: null, reading: false, again: false, note: '', posting: false,
      editing: null, versions: new Set(), active: '', menu: false, composing: false, redraw: false, newFrom: null };
    const sessionId = str(o.sessionId || (o.stage && o.stage.key));
    const teamId = str(o.teamId || (o.stage && o.stage.teamId));
    const draftCall = typeof o.draftCall === 'function' ? o.draftCall : (o.sessionId ? o.call : null);
    const drafts = parts.createThreadDrafts({ sessionId, teamId, call: draftCall, timers: o.timers, doc });
    const toast = parts.createToast({ host: el, doc, timers: o.timers });
    const deleteConfirm = parts.createDeleteConfirm({ doc, rootOf: () => st.root,
      alive: (id) => { const r = replyOf(id); return Boolean(!st.disposed && st.root && !st.editing && r && !r.deleted); },
      canDelete: (id) => Boolean(!st.disposed && st.root && !st.editing && writer() && own(replyOf(id))),
      remove: (rootId, id) => o.call('conversationThreadDelete', { root_id: rootId, reply_id: id }),
      onDeleted: (answer) => { expectRev(answer); void read(); }, onError: (error) => refusal(error, false),
      restoreFocus: (id) => rowEl(id) || q('.team-msg[tabindex="0"], .team-msg') || el });
    const names = new Map(); // root id -> { shown "@Name" -> wire token } of the mentions picked in that draft
    const bodies = new Map(); // reply id -> { text, html }
    const arrivals = motion().createArrivals();
    let reactions = null;
    // Row 223 L73: the reply box's files (the Project Chat box's staging, 4 a reply); none when the conversation gave no stage.
    const replyFiles = o.stage ? parts.createReplyFiles({ stage: o.stage, redraw: () => { if (!st.disposed) draw(); } }) : null;
    const decisions = parts.createThreadDecisions({ o, el, teamId, sessionId, writer: () => writer(), rootOf: () => st.root, infoOf: () => info(), redraw: () => draw(), say: (text) => toast.say(text), focusRow: (id) => { const r = rowEl(id); if (r) r.focus(); } });
    const nameFor = (id) => tl.clean(o.nameOf(id), 64);
    const writer = () => Boolean(o.mayWrite());
    const replies = () => (st.thread && Array.isArray(st.thread.replies) ? st.thread.replies.map(replyShape).filter(Boolean) : []);
    const replyOf = (id) => replies().find((r) => r.id === id) || null;
    const own = (r) => Boolean(r && !r.deleted && r.author && r.author.kind === 'member' && r.author.member_id === o.me());
    const info = () => (st.root ? o.rootInfo(st.root.id, st.root.kind) || null : null);
    const q = (selector) => el.querySelector(selector);
    const rowEl = (id) => row.rowOf(el, id);
    const isFirst = () => !replies().length && !((o.counts.of(st.root.id) || {}).reply_count > 0);

    function refusal(error, first) {
      const reason = error && error.reason;
      if (reason === 'team_thread_limit') return first ? jt('team.thread.tooMany', 'This chat has too many threads.') : jt('team.thread.full', 'This thread is full.');
      return parts.fileRefusal(error) || o.errorText(error);
    }

    // ---------------------------------------------------------- drawing

    function author(a) {
      const id = a && a.kind === 'member' ? str(a.member_id) : '';
      const name = id ? nameFor(id) : '';
      if (!name) return { name: jt('team.chat.formerMember', 'Former member'), initial: '', former: true, avatarIcon: null, avatarColor: null, avatarKey: '' };
      const av = typeof o.avatarOf === 'function' ? o.avatarOf(id) : null;
      const avatarIcon = (av && av.icon) || null;
      const avatarColor = (av && av.color) || null;
      return { name, initial: Array.from(name)[0] || '', avatarIcon, avatarColor, avatarKey: avatarIcon || avatarColor ? (avatarIcon || '') + ':' + (avatarColor || '') : '' };
    }
    const ctx = { author, nameOf: (id) => nameFor(id) || jt('team.chat.formerMember', 'Former member'), online: true };

    function messageOf(r) {
      const deleted = r.deleted && typeof r.deleted === 'object' ? { by: str(r.deleted.by), at: when(r.deleted.at) } : null;
      return { id: r.id, author: r.author, created_at: when(r.created_at) || '', text: deleted ? '' : str(r.text), mentions: deleted ? [] : mentionsOf(r), reply_count: 0, reactions: r.reactions || {}, rev: st.rev,
        ...(deleted ? { deleted } : r.edited_at ? { edited_at: when(r.edited_at) } : {}) };
    }
    function bodyOf(m) {
      if (!m.text) return '';
      const seen = m.mentions.length ? m.text + '\u0000' + m.mentions.join(',') : m.text;
      const hit = bodies.get(m.id);
      if (hit && hit.text === seen) return hit.html;
      const html = String(o.markdown(m.text, m.mentions) || '');
      bodies.set(m.id, { text: seen, html });
      return html;
    }
    function actsHtml(r, mark) {
      if (r.deleted) return '';
      const inner = (writer() && mark ? mark.smiley || '' : '') + parts.moreHtml();
      return '<div class="team-acts" role="toolbar" aria-label="' + escapeHtml(jt('team.acts.label', 'Message actions')) + '">' + inner + '</div>';
    }
    const footHtml = (r) => (decisions ? decisions.html(r.id) : '');
    function replyHtml(r, prev) {
      const m = messageOf(r);
      const first = !row.sameRun(prev, m);
      const mark = reactions && !m.deleted ? reactions.of(m) : null;
      const editing = st.editing && st.editing.id === r.id;
      const made = { message: m, first, inThread: true, body: bodyOf(m), edit: editing ? parts.editHtml(st.editing.note) : '',
        after: st.versions.has(r.id) && m.edited_at && !editing ? parts.versionsHtml(r, o.timeText, (text) => o.markdown(text, m.mentions)) : '',
        foot: footHtml(r) + (mark ? mark.note || '' : ''), acts: actsHtml(r, mark), ...(mark ? { chips: mark.chips, pin: mark.pin } : {}) };
      const sent = o.files && !m.deleted ? o.files.html('reply:' + r.id, r.attachments) : ''; // row 223 L74.2: the reply's files, under its text
      if (sent) made.files = sent;
      const who = author(m.author);
      const inner = parts.withTip(row.rowInnerHtml(made, ctx), who, who.former ? '' : o.roleOf(str(m.author && m.author.member_id)));
      return { m, html: '<div class="team-msg" data-first="' + first + '" data-message-id="' + escapeHtml(r.id) + '" tabindex="-1">' + inner + '</div>' };
    }
    function repliesHtml() {
      if (st.phase === 'loading') return '<p class="team-thread__loading" role="status">' + escapeHtml(jt('team.thread.loading', 'Loading replies…')) + '</p>';
      if (st.phase === 'error') {
        return '<p class="team-thread__error" role="alert" dir="auto">' + escapeHtml(o.errorText(st.error)) + '</p>'
          + actionButton({ label: jt('team.chat.tryAgain', 'Try again'), size: 'sm', dataset: { 'thread-action': 'retry' } });
      }
      const list = replies();
      if (!list.length) return '';
      const count = Number.isSafeInteger(st.thread.reply_count) ? st.thread.reply_count : list.length;
      let out = '<div class="team-thread__count">' + escapeHtml(jtn('team.thread.count', count, {}, '{count} reply', '{count} replies')) + '</div>';
      let prev = null;
      const newAt = st.newFrom === null ? -1 : marks.firstNewIndex(list, st.newFrom, o.me());
      list.forEach((r, i) => {
        if (i === newAt) { out += parts.newLineHtml(); prev = null; } // the next reply starts its own run
        const drawn = replyHtml(r, prev);
        out += drawn.html;
        prev = drawn.m;
      });
      return out;
    }
    function threadHtml() {
      const i = info();
      const write = writer();
      const live = replies().some((r) => !r.deleted && str(r.text));
      return parts.rootHtml(onWords(i), i, Boolean(i) && typeof o.onShow === 'function') + '<p class="team-col-thread__note">' + escapeHtml(write ? jt('team.thread.note', 'Jenny does not read threads. Bring what you agree on into the chat.')
        : jt('team.thread.noteReader', 'Jenny does not read threads.')) + '</p>'
        + '<div class="team-scroll team-col-thread__scroll" role="log" aria-label="' + escapeHtml(jt('team.thread.repliesLabel', 'Replies')) + '">' + repliesHtml() + '</div>'
        + (write ? parts.bringHtml(live && st.phase === 'ready') + parts.boxHtml(!o.online(), st.note || (replyFiles ? replyFiles.blockReason(st.root.id) : ''), st.posting,
          replyFiles ? { button: replyFiles.buttonHtml(st.root.id, o.online()), tray: replyFiles.trayHtml(st.root.id) } : null)
          : '<p class="team-conv__locked team-col-thread__locked" role="status">' + escapeHtml(jt('team.thread.readerLocked', 'You can read this thread. Only the project’s writers and admins can reply.')) + '</p>');
    }
    function listHtml() {
      const list = o.counts.list();
      if (!list.length) return '<p class="team-col-thread__empty">' + escapeHtml(jt('team.thread.empty', 'No threads yet. Use Reply in thread on any message, turn, plan or approval.')) + '</p>';
      return '<div class="team-scroll team-col-thread__scroll"><ul class="team-col-thread__list">' + list.map((t) => {
        const i = o.rootInfo(t.root_id, t.root_kind) || null;
        const line = i ? tl.clean(parts.firstLine(i.text), 200) : '';
        const fresh = o.marks ? o.marks.fresh(t.root_id, t) : 0; // replies this PC has not read: the same mark as the row's link
        const inner = '<span class="team-col-thread__on"><b>' + escapeHtml(onWords(i)) + '</b></span>'
          + (line ? '<span class="team-col-thread__excerpt" dir="auto">' + escapeHtml(line) + '</span>' : '')
          + '<span class="team-col-thread__when">' + row.threadLink(t, fresh).html + '</span>';
        return '<li>' + actionButton({ plain: true, className: 'team-col-thread__entry' + (fresh ? ' team-col-thread__entry--new' : ''), title: jt('team.thread.openTitle', 'Open this thread'),
          dataset: { 'thread-action': 'open', 'root-id': t.root_id, 'root-kind': t.root_kind, ...(fresh ? { unread: 'true' } : {}) }, trustedHtml: inner }) + '</li>';
      }).join('') + '</ul></div>';
    }

    // What had the focus, to give it back after a write.
    function focusMark() {
      const a = doc.activeElement;
      if (!a || !el.contains(a)) return null;
      if (a.classList.contains('team-composer__input')) return { sel: '.team-composer__input', start: a.selectionStart, end: a.selectionEnd };
      if (a.classList.contains('team-edit__input')) return { sel: '.team-edit__input', start: a.selectionStart, end: a.selectionEnd };
      if (a.dataset.threadAction) return { sel: '[data-thread-action="' + a.dataset.threadAction + '"]' };
      const r = a.closest('.team-msg[data-message-id]');
      return r ? { row: r.dataset.messageId } : null;
    }
    function giveBack(mark) {
      if (!mark) return;
      const target = mark.row ? rowEl(mark.row) : q(mark.sel);
      if (!target || target.disabled) return;
      target.focus();
      if (typeof mark.start === 'number' && typeof target.setSelectionRange === 'function') target.setSelectionRange(mark.start, mark.end);
    }
    function rove() {
      const list = [...el.querySelectorAll('.team-msg[data-message-id]')];
      const stop = list.find((r) => r.dataset.messageId === st.active) || list[list.length - 1];
      for (const r of list) r.tabIndex = r === stop ? 0 : -1;
    }
    // Row 271: marks the replies and chips that arrived. `pinned`: the log was at its end (or is drawn for the first time).
    function arrive(pinned) {
      const list = [...el.querySelectorAll('.team-msg[data-message-id]')].map((node) => ({ key: node.dataset.messageId, el: node, own: own(replyOf(node.dataset.messageId)) }));
      motion().paint(arrivals, st.root ? st.root.id : '', list, { ready: Boolean(st.root && st.phase === 'ready'), pinned });
    }

    // The same view drawn again keeps its scroll (at the end it stays at the end, so a new reply shows).
    let drawnFor = null;
    // While an IME composition is under way in a box nothing is drawn (replacing the box ends the composition and loses its text): the redraw waits for the end.
    function draw() {
      if (st.disposed) return;
      if (st.composing) { st.redraw = true; return; }
      st.redraw = false;
      const mark = focusMark();
      const view = st.root ? st.root.id : '';
      const sc = view === drawnFor ? q('.team-col-thread__scroll') : null;
      const kept = sc ? { top: sc.scrollTop, end: sc.scrollHeight - sc.scrollTop - sc.clientHeight < 8 } : null;
      // The same thread keeps its reply field (its text, and the @ list drawn in it); the focus and caret are given back below.
      const field = sc && st.root ? q('.team-composer__field') : null;
      drawnFor = view;
      if (field) field.remove();
      el.className = st.root ? 'team-col-thread' : 'team-col-thread team-col-thread--list';
      el.innerHTML = st.root ? threadHtml() : listHtml();
      const slot = field && q('.team-composer__field');
      if (slot) {
        const next = slot.querySelector('textarea');
        const old = field.querySelector('textarea');
        old.disabled = next.disabled;
        if (next.title) old.title = next.title; else old.removeAttribute('title');
        slot.replaceWith(field);
      }
      const scNow = kept && q('.team-col-thread__scroll');
      if (scNow) scNow.scrollTop = kept.end ? scNow.scrollHeight : kept.top;
      arrive(kept ? kept.end : true);
      const box = q('.team-composer__input');
      if (box && st.root && box.value !== drafts.get(st.root.id)) box.value = drafts.get(st.root.id);
      const edit = q('.team-edit__input');
      if (edit && st.editing) edit.value = st.editing.value;
      for (const id of st.versions) { const b = rowEl(id) && rowEl(id).querySelector('[data-team-msg-action="versions"]'); if (b) b.setAttribute('aria-expanded', 'true'); }
      rove();
      giveBack(mark);
      deleteConfirm.sync();
      if (o.files && st.root) o.files.hydrate(el);
      if (st.root) row.hydrateRichBlocks(el);
      if (typeof o.onAfterDraw === 'function') o.onAfterDraw();
    }

    // ---------------------------------------------------------- reading

    async function read() {
      if (!st.root || st.disposed) return;
      if (st.reading) { st.again = true; return; }
      st.reading = true;
      const at = st.root;
      const answer = await o.call('conversationThreadRead', { root_id: at.id });
      st.reading = false;
      if (st.disposed || !answer) return;
      if (st.root === at) {
        if (answer.ok) Object.assign(st, { thread: answer.thread && typeof answer.thread === 'object' ? answer.thread : null, rev: Number.isSafeInteger(answer.rev) ? answer.rev : st.rev, phase: 'ready', error: null });
        else if (st.phase !== 'ready') Object.assign(st, { phase: 'error', error: answer.error }); // a failed re-read keeps the replies shown
        if (st.editing && !own(replyOf(st.editing.id))) st.editing = null;
        draw();
      }
      if (st.again) { st.again = false; void read(); }
    }

    function makeReactions(at) {
      if (reactions) reactions.dispose();
      reactions = typeof o.createReactions === 'function' ? o.createReactions({ root: o.host, host: o.host, seq: () => st.rev, redraw: draw,
        ctx: () => ({ me: o.me(), canWrite: writer() && o.online(), online: o.online(), nameOf: nameFor }),
        messageOf: (id) => { const r = replyOf(id); return r ? messageOf(r) : null; },
        react: (id, key, on) => o.call('conversationThreadReact', { root_id: at.id, reply_id: id, key, on }) }) : null;
    }

    // ---------------------------------------------------------- writing

    // An own write is read again at once; its change event (the same rev) then reads nothing more.
    function expectRev(answer) { if (Number.isSafeInteger(answer.rev)) st.expect = Math.max(st.expect, answer.rev); }

    async function post() {
      const at = st.root;
      if (!at || st.posting || !writer() || !o.online()) return;
      const box = q('.team-composer__input');
      if (box && box.value !== drafts.get(at.id)) drafts.set(at.id, box.value);
      const sent = drafts.get(at.id);
      const text = str(sent).trim();
      if (!text) return;
      const wire = writes.toWire(text, names.get(at.id) || new Map()); // the picked names as the host reads them: <@member_id>
      if ([...wire].length > TEXT_MAX) { st.note = jt('team.thread.tooLong', 'This reply is too long.'); draw(); return; }
      const ids = writes.tokenIds(wire).filter((id) => id.startsWith('member_')).slice(0, MENTIONS_MAX);
      const uploads = replyFiles ? replyFiles.release(at.id) : null; // pictures held until now (JB-662)
      if (uploads) {
        if (await uploads && !st.disposed && st.root === at && drafts.get(at.id) === sent) await post();
        return;
      }
      if (replyFiles && replyFiles.blockReason(at.id)) return; // the box's hint says why (files still uploading, or one that failed)
      const first = isFirst();
      const files = replyFiles ? replyFiles.ids(at.id) : [];
      Object.assign(st, { posting: true, note: '' });
      draw();
      const answer = await o.call('conversationThreadPost', { root_id: at.id, root_kind: at.kind, text: wire, ...(ids.length ? { mentions: ids } : {}), ...(files.length ? { attachment_ids: files } : {}) });
      if (st.disposed || !answer) return;
      st.posting = false;
      if (answer.ok) { if (drafts.get(at.id) === sent) { drafts.clear(at.id); names.delete(at.id); } expectRev(answer); if (files.length) replyFiles.clearSent(at.id, files); } // words typed meanwhile stay; a refusal keeps the chips
      if (st.root === at) st.note = answer.ok ? '' : refusal(answer.error, first);
      draw();
      if (answer.ok && st.root === at) void read();
    }

    function openEdit(id) {
      const r = replyOf(id);
      if (!writer() || !own(r) || (st.editing && st.editing.busy)) return;
      st.editing = { id, value: str(r.text), note: '', busy: false };
      deleteConfirm.drop();
      draw();
      const box = q('.team-edit__input');
      if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
    }
    function closeEdit() {
      const id = st.editing && st.editing.id;
      st.editing = null;
      draw();
      const r = id && rowEl(id);
      if (r) r.focus();
    }
    async function saveEdit() {
      const e = st.editing;
      if (!e || e.busy) return;
      const r = replyOf(e.id);
      const text = e.value.trim();
      if (!text || !r) return;
      if (text === r.text) { closeEdit(); return; }
      if ([...text].length > TEXT_MAX) { e.note = jt('team.thread.tooLong', 'This reply is too long.'); draw(); return; }
      e.busy = true;
      const answer = await o.call('conversationThreadEdit', { root_id: st.root.id, reply_id: e.id, text });
      e.busy = false;
      if (st.disposed || !answer || st.editing !== e) return;
      if (answer.ok) { expectRev(answer); closeEdit(); void read(); return; }
      e.note = refusal(answer.error, false);
      draw();
    }

    const askDelete = (id) => deleteConfirm.ask(id);

    function bring() {
      const i = info();
      const text = parts.excerpt({ what: i ? i.what : jt('team.thread.earlier', 'an earlier message'), rootText: i ? i.text : '', replies: replies(), nameOf: o.nameOf });
      if (text) o.onBring(text);
    }

    function toggleVersions(id) {
      if (st.versions.has(id)) st.versions.delete(id); else st.versions.add(id);
      draw();
    }

    // ---------------------------------------------------------- the menu

    async function copyText(text, said) {
      const ok = await parts.writeClipboard(doc, text);
      if (!st.disposed) toast.say(ok ? said : jt('team.message.copyFailed', 'The message could not be copied.'));
    }
    const copySource = (reply, textOverride) => copyText(parts.quoteReply({ reply, where: onWords(info()), nameOf: o.nameOf, timeText: o.timeText, textOverride }), jt('team.message.copiedWithSource', 'Copied with source'));
    function bringOne(reply) {
      const i = info();
      const text = parts.excerpt({ what: i ? i.what : jt('team.thread.earlier', 'an earlier message'), rootText: i ? i.text : '', replies: [reply], nameOf: o.nameOf });
      if (text && typeof o.onBring === 'function') o.onBring(text);
    }
    function openMenu(r, point, event) {
      const menu = menuApi();
      const reply = r && replyOf(r.dataset.messageId);
      if (!menu || typeof menu.show !== 'function' || !reply || reply.deleted) return false;
      const rowItems = parts.replyMenuItems({ reply, rowEl: r, writer: writer(), own: own(reply), nameOf: o.nameOf, copy: copyText, copySource, bringOne, saveDecisionItem: decisions.item(reply), openEdit, askDelete });
      const items = parts.resolveReplyMenuItems({ event, doc, reply, rowItems, copyText, copySource });
      const more = r.querySelector('[data-team-msg-action="more"]');
      const anchor = more || r;
      st.menu = true;
      if (more) more.setAttribute('aria-expanded', 'true');
      menu.show({ ...(point ? { anchorX: point.x, anchorY: point.y } : { anchorEl: anchor }), rootEl: anchor, restoreFocusTo: r, className: 'team-msg-menu',
        ariaLabel: jt('team.acts.label', 'Message actions'), items,
        onHide: () => { st.menu = false; if (more && more.isConnected) more.setAttribute('aria-expanded', 'false'); } });
      return true;
    }
    function openListMenu(entry, point) {
      const menu = menuApi();
      const rootId = entry && entry.dataset ? entry.dataset.rootId : '';
      const rootKind = entry && entry.dataset ? str(entry.dataset.rootKind) : '';
      if (!menu || typeof menu.show !== 'function' || !rootId) return false;
      const i = o.rootInfo(rootId, rootKind) || null;
      const preview = (i ? tl.clean(parts.firstLine(i.text), 200) : '') || onWords(i);
      const items = parts.listMenuItems({ hasRoot: Boolean(i), canShow: typeof o.onShow === 'function', preview,
        onOpen: () => { api.open(rootId, rootKind); if (o.onOpen) o.onOpen(rootId, rootKind); },
        onShow: () => { if (typeof o.onShow === 'function') o.onShow(rootId, rootKind); }, onCopy: (text) => copyText(text, jt('team.conv.copied', 'Copied')) });
      st.menu = true;
      menu.show({ ...(point ? { anchorX: point.x, anchorY: point.y } : { anchorEl: entry }), rootEl: entry, restoreFocusTo: entry, className: 'team-msg-menu',
        ariaLabel: jt('team.thread.listActions', 'Thread actions'), items, onHide: () => { st.menu = false; } });
      return true;
    }

    // ---------------------------------------------------------- events

    function threadAction(target) {
      const at = st.root;
      switch (target.dataset.threadAction) {
        case 'open': api.open(target.dataset.rootId, target.dataset.rootKind); if (o.onOpen) o.onOpen(target.dataset.rootId, target.dataset.rootKind); return;
        case 'show': if (at && typeof o.onShow === 'function') o.onShow(at.id, at.kind); return;
        case 'retry': if (at) { Object.assign(st, { phase: 'loading', error: null }); draw(); void read(); } return;
        case 'reply': void post(); return;
        case 'bring': bring(); return;
        case 'attach': if (at && replyFiles) void replyFiles.pick(at.id); return;
        case 'attach-markup': if (at && replyFiles) replyFiles.markUp(at.id, target.dataset.teamUpload, target); return;
        case 'attach-start-over': if (at && replyFiles) replyFiles.startOver(at.id, target.dataset.teamUpload, target); return;
        case 'attach-remove': if (at && replyFiles) { replyFiles.remove(at.id, target.dataset.teamUpload); const box = q('.team-composer__input'); if (box && !box.disabled) box.focus(); } return;
        default:
      }
    }
    function msgAction(target) {
      const r = target.closest('.team-msg[data-message-id]');
      const id = r ? r.dataset.messageId : '';
      switch (target.dataset.teamMsgAction) {
        case 'more': openMenu(r, null); return;
        case 'versions': if (id) toggleVersions(id); return;
        case 'edit-save': void saveEdit(); return;
        case 'edit-cancel': closeEdit(); return;
        default:
      }
    }
    function onClick(event) {
      const from = (selector) => (event.target && event.target.closest ? event.target.closest(selector) : null);
      const r = from('.team-msg[data-message-id]');
      if (r && el.contains(r)) st.active = r.dataset.messageId;
      const mark = from('[data-team-msg-action]');
      if (mark && el.contains(mark) && !mark.disabled && mark.getAttribute('aria-disabled') !== 'true') {
        if (reactions && reactions.click(mark)) return;
        msgAction(mark);
        return;
      }
      const target = from('[data-thread-action]');
      if (target && el.contains(target) && !target.disabled) threadAction(target);
    }
    function onKeydown(event) {
      const t = event.target;
      if (!t || !el.contains(t) || !t.classList) return;
      if (t.classList.contains('team-edit__input')) {
        if (writes.isCloseKey(event)) { event.preventDefault(); event.stopPropagation(); closeEdit(); } else if (writes.isPlainEnter(event)) { event.preventDefault(); void saveEdit(); }
        return;
      }
      if (t.classList.contains('team-composer__input')) { if (writes.isPlainEnter(event)) { event.preventDefault(); void post(); } return; }
      if (!st.menu && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) {
        if (t.classList.contains('team-msg') && openMenu(t, null)) { event.preventDefault(); return; }
        if (t.dataset && t.dataset.threadAction === 'open' && openListMenu(t, null)) { event.preventDefault(); return; }
      }
      if (!t.classList.contains('team-msg') || st.menu) return;
      row.moveRowFocus(event, el);
      const now = doc.activeElement;
      if (now && now !== t && now.classList && now.classList.contains('team-msg')) st.active = now.dataset.messageId || '';
    }
    function onContextMenu(event) {
      const t = event.target;
      if (!t || !t.closest || event.defaultPrevented || t.closest(KEEP_BROWSER_MENU)) return;
      const r = t.closest('.team-msg[data-message-id]');
      if (r && el.contains(r)) { if (openMenu(r, { x: event.clientX, y: event.clientY }, event)) event.preventDefault(); return; }
      const entry = t.closest('[data-thread-action="open"][data-root-id]');
      if (entry && el.contains(entry) && openListMenu(entry, { x: event.clientX, y: event.clientY })) event.preventDefault();
    }
    function onInput(event) {
      const t = event.target;
      if (!t || !t.classList) return;
      if (t.classList.contains('team-composer__input') && st.root) drafts.set(st.root.id, t.value);
      else if (t.classList.contains('team-edit__input') && st.editing) st.editing.value = t.value;
    }
    // A composition starts and ends in a box; the text it commits is the box's draft before anything is drawn.
    function onComposition(event) {
      if (!event.target || !event.target.closest || !event.target.closest('textarea')) return;
      st.composing = event.type === 'compositionstart';
      if (st.composing) return;
      onInput(event);
      if (st.redraw) draw();
    }
    const listeners = [['click', onClick], ['keydown', onKeydown], ['contextmenu', onContextMenu], ['input', onInput], ['compositionstart', onComposition], ['compositionend', onComposition]];
    for (const [type, handler] of listeners) o.host.addEventListener(type, handler);
    const intake = replyFiles ? parts.createDropIntake({ host: o.host, el, ready: () => Boolean(st.root && writer()), online: o.online,
      onFiles: (files) => replyFiles.addFiles(st.root.id, files), onOffline: () => { st.note = jt('team.attach.dropOffline', 'Files need the team online'); draw(); } }) : null;
    // @ in the reply box: the project's people (never Jenny), picked as in the Project Chat box.
    const mentions = typeof o.people === 'function' ? parts.createMentions({ el, people: o.people, field: () => q('.team-composer__input'), shell: () => q('.team-composer__field') || el,
      mentioned: (person) => { if (st.root) { if (!names.has(st.root.id)) names.set(st.root.id, new Map()); names.get(st.root.id).set('@' + person.name, '<@' + person.id + '>'); } } }) : null;

    const api = {
      open(rootId, rootKind) {
        if (st.disposed || typeof rootId !== 'string' || !rootId) return;
        const same = st.root && st.root.id === rootId;
        st.root = { id: rootId, kind: str(rootKind) };
        if (!same) {
          // What this PC had read when the thread was opened (before the column marks it read): the "New" line is placed from it.
          const now = o.counts.of(rootId);
          const readTo = o.marks ? o.marks.seen(rootId) : 0;
          Object.assign(st, { thread: null, rev: -1, expect: -1, phase: 'loading', error: null, note: '', editing: null, active: '', composing: false,
            newFrom: o.marks && now && now.reply_count > readTo ? readTo : null });
          deleteConfirm.drop();
          st.versions.clear();
          makeReactions(st.root);
        }
        draw();
        if (!same) drafts.restore(rootId, (text) => { if (!st.disposed && st.root && st.root.id === rootId) { const box = q('.team-composer__input'); if (box && !box.value) box.value = text; } });
        if (!same && writer() && !((o.counts.of(rootId) || {}).reply_count > 0)) { const box = q('.team-composer__input'); if (box && !box.disabled) box.focus(); }
        void read();
      },
      list() {
        if (st.disposed) return;
        Object.assign(st, { root: null, thread: null, rev: -1, phase: 'list', editing: null, composing: false, newFrom: null });
        deleteConfirm.drop();
        if (reactions) { reactions.dispose(); reactions = null; }
        draw();
      },
      // A thread changed (the conversation applied it to the counts first).
      // `moved`: false when the counts did not change (the list then stays as drawn).
      changed(event, moved) {
        if (st.disposed || !event) return;
        if (!st.root) { if (moved !== false) draw(); return; }
        if (event.root_id === st.root.id && Number.isSafeInteger(event.rev) && event.rev > st.rev && event.rev > st.expect) void read();
      },
      refresh() {
        if (!writer()) st.editing = null;
        draw();
      },
      current: () => (st.root ? { rootId: st.root.id, rootKind: st.root.kind } : null),
      focus() {
        const box = st.root && writer() ? q('.team-composer__input') : null;
        const target = box && !box.disabled ? box : el.querySelector('button:not([disabled]), textarea:not([disabled]), [tabindex="0"]');
        if (target) target.focus();
      },
      dispose() {
        if (st.disposed) return;
        st.disposed = true;
        for (const [type, handler] of listeners) o.host.removeEventListener(type, handler);
        if (intake) intake.dispose();
        if (decisions) decisions.dispose();
        deleteConfirm.dispose();
        toast.dispose();
        if (mentions) mentions.dispose();
        if (replyFiles) replyFiles.dispose();
        if (st.menu) { const menu = menuApi(); if (menu && typeof menu.hide === 'function') menu.hide({ restoreFocus: false }); }
        if (reactions) { reactions.dispose(); reactions = null; }
        drafts.dispose();
        names.clear();
        bodies.clear();
        el.remove();
      },
    };
    return api;
  }

  return { createThreadCounts, createThreadPanel, excerpt: parts.excerpt, EXCERPT_MAX: parts.EXCERPT_MAX, REPLY_FILES_MAX: parts.REPLY_FILES_MAX };
});
