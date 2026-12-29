/* Team tab: the pieces of a side-thread panel that are not its state (row 223 Phase 2, extracted for the closeout, ledger L44 and L45).
 * renderer-team-project-thread.js is the panel; this file holds what it draws and says, so the panel stays within its size:
 * - `excerpt`: the text Bring into chat puts in the main box: a header naming the root, then every reply that is not deleted behind
 *   "> " with its author's name, the newest kept when they do not all fit in 4,000 characters. Pure. `firstLine` and `cutTo`
 *   are its helpers (other modules keep their own, for other rules: renderer-team-decision-save.js `firstLine`, renderer-team-project-queue.js `firstLine`).
 * - The markup #team's message rows use for a reply's More button, edit box and delete confirm, and the author's "{name} · {role}" tooltip
 *   (renderer-team-message-actions.js and renderer-team-project-rows.js `meta()` draw them inside their own closures and export no
 *   builder, so the panel's copy lives here, once): `moreHtml`, `editHtml`, `confirmHtml`, `withTip`; and the panel's own: `versionsHtml`,
 *   `boxHtml`, `bringHtml`, `rootHtml`, `newLineHtml` (the quiet "New" line above the first reply that was new when the thread was opened).
 * - Row 223 L73: the reply box's files. `createReplyFiles`: one held list per thread root (renderer-team-attach.js `createHeld`, the Project Chat
 *   box's own staging: the same upload queue, states, chips and hour's expiry), at most 4 a reply (`REPLY_FILES_MAX`, the host's
 *   `LIMITS.THREAD_REPLY_ATTACHMENTS_MAX`), kept in memory while the conversation is open and never in a draft; `boxHtml` takes the Attach
 *   button and the chips; `fileRefusal` words four of the host's refusals for a reply.
 * - `createMentions`: the Project Chat message box's `@` picker (renderer-team-project-paths.js `createPaths`) on the reply box, offering the
 *   conversation's people and never Jenny (threads are human-only).
 * Host text is untrusted: every piece is escaped where it enters markup. Lazy with the Team tab. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-message-row'), require('./renderer-team-project-timeline'));
    return;
  }
  root.rendererTeamThreadParts = factory(root.rendererTeamMessageRow, root.rendererTeamProjectTimeline);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (row, tl) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const jtn = (globalThis.jennyI18n && globalThis.jennyI18n.tn) || function (k, count, params, one, other) { return jt.call(null, k, count === 1 ? one : other, Object.assign({ count }, params || {})); };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  let nodeButton;
  const actionButton = (o) => ((globalThis.inventory || 0).actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);
  function lazy(global, file) { if (globalThis[global]) return globalThis[global]; try { return require(file); } catch (_error) { return null; } }
  const teamModal = () => globalThis.rendererTeamModal || (typeof module === 'object' && module.exports ? require('./renderer-team-modal') : null);

  const REPLY_FILES_MAX = 4; // the host's LIMITS.THREAD_REPLY_ATTACHMENTS_MAX (tests/renderer-team-host-bounds.test.js)
  const REPLY_ROOTS_MAX = 8; // threads whose staged files this panel holds at once
  const REPLY_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'text/plain']); // what the Project Chat box takes (renderer-team-project-queue.js)
  const REPLY_TEXT_MAX = 1_000_000;
  const CLIP = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 7.6 8.1 12.5a3.2 3.2 0 0 1-4.6-4.6l5.3-5.3a2.1 2.1 0 0 1 3 3L6.6 10.8a1.1 1.1 0 0 1-1.5-1.5l4.6-4.6"/></svg>';
  const MIC = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="6" y="2" width="4" height="7.5" rx="2"/><path d="M3.75 7.5a4.25 4.25 0 0 0 8.5 0M8 11.75V14"/></svg>';
  const EXCERPT_MAX = 4000;
  const HEAD_MAX = 80; // the root's first line in the excerpt's header
  const ROOT_SHOWN_MAX = 600; // the root's text under the panel's head
  const DOTS = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></svg>'; // renderer-team-message-actions.js
  const AUTHOR = '<span class="team-msg__author" dir="auto">';
  const WIRE_MENTION = /<@(member_[A-Za-z0-9_-]{1,64}|jenny|channel)>/g;
  const TEAM_TOKEN = /jenny-team:[A-Za-z0-9_/-]+/gu;
  const DRAFT_STORE_KEY = 'jenny.teamThreadDrafts.v1';
  const DRAFTS_MAX = 64;
  const DRAFT_TEXT_MAX = 16_000;
  const TOAST_MS = 1800;
  const str = (v) => (typeof v === 'string' ? v : '');

  // ------------------------------------------------------------ excerpt

  const firstLine = (text) => lazy('rendererTeamCommon', './renderer-team-common').firstLine(text);
  // `text` cut to `max` UTF-16 units at most, an ellipsis at the end when cut.
  function cutTo(text, max) {
    if (text.length <= max) return text;
    let out = '';
    for (const ch of text) { if (out.length + ch.length + 1 > max) break; out += ch; }
    return out.trimEnd() + '…';
  }
  const nameIn = (nameOf, id) => tl.clean(typeof nameOf === 'function' ? nameOf(id) : '', 64) || jt('team.chat.formerMember', 'Former member');
  function quoteOf(reply, nameOf) {
    const lines = str(reply.text).split(/\r\n|\r|\n/);
    const by = reply.author && reply.author.kind === 'member' ? str(reply.author.member_id) : '';
    return ['> ' + nameIn(nameOf, by) + ': ' + lines[0]].concat(lines.slice(1).map((line) => '> ' + line)).join('\n');
  }
  const compose = (head, blocks, cut) => [head].concat(cut ? [jt('team.thread.bringCut', '> (earlier replies left out)')] : [], blocks).join('\n') + '\n\n';

  // The newest quotes that fit in `max`; when not even the newest fits whole, it is cut at its end.
  function fitNewest(head, blocks, max) {
    const cutLine = jt('team.thread.bringCut', '> (earlier replies left out)');
    let used = head.length + cutLine.length + 3;
    const kept = [];
    for (let i = blocks.length - 1; i >= 0 && used + blocks[i].length + 1 <= max; i -= 1) { kept.unshift(blocks[i]); used += blocks[i].length + 1; }
    if (kept.length) return compose(head, kept, true);
    const left = blocks.length > 1;
    const room = max - (left ? head.length + cutLine.length + 3 : head.length + 2) - 1;
    if (room < 2) return cutTo(head, Math.max(0, max - 2)) + '\n\n';
    return compose(head, [cutTo(blocks[blocks.length - 1], room)], left);
  }

  // `what`: the root already worded ("Dot's message", "the plan"); `rootText`: its plain text; `replies`: the thread's, oldest first.
  function excerpt({ what, rootText, replies, nameOf, max = EXCERPT_MAX } = {}) {
    const live = (Array.isArray(replies) ? replies : []).filter((r) => r && !r.deleted && str(r.text));
    if (!live.length) return '';
    const text = cutTo(tl.clean(firstLine(rootText), Infinity), HEAD_MAX);
    const head = text ? jt('team.thread.bringHead', 'From the thread on {what} "{text}":', { what: str(what), text })
      : jt('team.thread.bringHeadBare', 'From the thread on {what}:', { what: str(what) });
    const blocks = live.map((r) => quoteOf(r, nameOf));
    const whole = compose(head, blocks, false);
    return whole.length <= max ? whole : fitNewest(head, blocks, max);
  }

  // ------------------------------------------------------------ markup

  // D3 B: unified inline Markdown disclosure block directly under the reply body.
  function versionsHtml(reply, timeText, renderMarkdown) {
    const edits = (Array.isArray(reply.edits) ? reply.edits : []).filter((e) => e && typeof e.text === 'string')
      .slice().sort((a, b) => row.toMs(b.edited_at) - row.toMs(a.edited_at));
    const render = typeof renderMarkdown === 'function' ? (text) => String(renderMarkdown(text) || '') : (text) => escapeHtml(text);
    const head = jt('team.hist.headingCount', 'Earlier versions ({count})', { count: edits.length });
    return '<div class="team-inline-hist" role="region" aria-label="' + escapeHtml(jt('team.hist.heading', 'Earlier versions')) + '">'
      + '<div class="team-inline-hist__head">' + escapeHtml(head) + '</div>'
      + edits.map((e) => '<div class="team-ver"><div class="team-ver__when"><time datetime="' + escapeHtml(String(e.edited_at || '')) + '">'
        + escapeHtml(timeText(e.edited_at)) + '</time></div><div class="team-ver__text" dir="auto">' + render(e.text) + '</div></div>').join('')
      + '</div>';
  }

  // The name's tooltip, as renderer-team-project-rows.js `meta()` draws it.
  function withTip(inner, who, role) {
    if (who.former || !inner.includes(AUTHOR)) return inner;
    const tip = role ? jt('team.conv.nameRole', '{name} · {role}', { name: who.name, role }) : who.name;
    return inner.replace(AUTHOR, () => '<span class="team-msg__author" dir="auto" title="' + escapeHtml(tip) + '">');
  }

  function editHtml(note) {
    const button = (label, act, variant = 'ghost') => actionButton({ label, size: 'sm', variant, className: 'team-foot-btn', dataset: { 'team-msg-action': act } });
    return '<div class="team-edit"><textarea class="team-edit__input" rows="2" dir="auto" spellcheck="true" aria-label="' + escapeHtml(jt('team.edit.label', 'Edit message')) + '"></textarea>'
      + '<div class="team-edit__bar"><span class="team-edit__hint" role="status">' + escapeHtml(note || jt('team.edit.hint', 'Enter to save · Esc to cancel')) + '</span>'
      + button(jt('settings.team.cancel', 'Cancel'), 'edit-cancel') + button(jt('team.edit.save', 'Save'), 'edit-save', 'primary') + '</div></div>';
  }

  const confirmHtml = () => '';
  function createDeleteConfirm({ doc, rootOf, canDelete, alive, remove, onDeleted, onError, restoreFocus }) {
    const modal = teamModal().createModalHost({ id: 'team-project-thread-modal', doc });
    let pendingId = null;
    let busy = false;
    let note = '';
    let disposed = false;
    function clear() {
      pendingId = null;
      busy = false;
      note = '';
    }
    function drop() {
      clear();
      modal.close({ restore: false, reason: 'close' });
    }
    async function confirm() {
      const id = pendingId;
      const at = rootOf();
      if (!id || !at || busy) return;
      if (!canDelete(id)) { clear(); modal.sync(null); return; }
      busy = true;
      note = '';
      sync();
      const answer = await remove(at.id, id);
      if (disposed || !answer || rootOf() !== at) return;
      if (pendingId === id) busy = false;
      if (answer.ok) {
        if (pendingId === id) { clear(); modal.sync(null); }
        onDeleted(answer);
        return;
      }
      if (pendingId === id) { note = onError(answer.error); sync(); }
    }
    function sync() {
      if (disposed) return;
      if (!pendingId || !alive(pendingId) || (!busy && !canDelete(pendingId))) {
        clear();
        modal.sync(null);
        return;
      }
      const id = pendingId;
      modal.sync({
        key: 'delete:' + id,
        tone: 'danger',
        title: jt('team.thread.deleteTitle', 'Delete reply'),
        summary: jt('team.thread.deleteConfirm', 'Delete this reply? This cannot be undone.'),
        bodyHtml: note ? '<p class="team-set-note" role="alert" dir="auto">' + escapeHtml(note) + '</p>' : '',
        actions: [
          { id: 'cancel', label: jt('settings.team.cancel', 'Cancel'), variant: 'secondary', disabled: busy },
          { id: 'confirm', label: jt('team.out.delete', 'Delete'), variant: 'primary', disabled: busy },
        ],
        canClose: () => !busy,
        onAction: (action) => { if (action === 'confirm' && !busy) void confirm(); },
        onClose: () => { clear(); },
        restoreFocus: () => restoreFocus(id),
      });
    }
    return {
      ask(id) {
        if (disposed || !canDelete(id)) return;
        pendingId = id;
        busy = false;
        note = '';
        sync();
      },
      sync,
      drop,
      dispose() { disposed = true; clear(); modal.dispose(); },
    };
  }

  function moreHtml() {
    const label = jt('team.acts.more', 'More actions');
    return actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: label, title: label, ariaHaspopup: 'menu', tabIndex: -1, dataset: { 'team-msg-action': 'more' }, trustedHtml: DOTS });
  }

  // Matching renderer-team-project-box.js `micHtml`: greyed with its reason while dictation is off or offline.
  function micHtml(offline, offTitle) {
    const on = globalThis.rendererDictationLive?.isEnabled?.() === true;
    const base = globalThis.rendererDictationController?.micButtonOptions?.() || {};
    const disabled = offline || !on;
    const title = offline ? offTitle : (on ? base.title : jt('team.box.dictateOff', 'Turn on dictation in Settings to use it here.'));
    return actionButton({ ...base, plain: true, className: 'team-icon-btn', ariaLabel: jt('team.box.dictate', 'Dictate'), disabled, dataset: { 'dictation-button': 'true' },
      title, trustedHtml: base.trustedHtml || MIC });
  }

  // `offline`: the team is not online; `note`: the hint line's words (a refusal), else the keys; `files`: { button, tray } of `createReplyFiles`, or none.
  function boxHtml(offline, note, posting, files) {
    const off = offline ? jt('team.thread.offline', 'Replies need the team online') : '';
    const label = jt('team.thread.placeholder', 'Reply in thread');
    return '<div class="team-col-thread__box"><div class="team-composer">' + (files ? files.tray : '') + '<div class="team-composer__field"><textarea class="team-composer__input" dir="auto" rows="1" spellcheck="true" data-composer-image-paste="true" data-dictation-target="team-project-thread" aria-label="'
      + escapeHtml(label) + '" placeholder="' + escapeHtml(label) + '"' + (offline ? ' disabled title="' + escapeHtml(off) + '"' : '') + '></textarea></div>'
      + '<div class="team-composer__bar"><div>' + (files ? files.button : '') + micHtml(offline, off) + '<span class="team-composer__hint" dir="auto" role="status">' + escapeHtml(note || jt('team.thread.hint', 'Enter replies · Shift+Enter adds a line')) + '</span></div>'
      + '<div>' + actionButton({ label: jt('team.thread.reply', 'Reply'), variant: 'primary', size: 'sm', title: off || jt('team.thread.replyTitle', 'Reply (Enter)'), disabled: offline, ariaBusy: posting,
        dataset: { 'thread-action': 'reply' } }) + '</div></div></div></div>';
  }

  function bringHtml(enabled) {
    return '<div class="team-col-thread__bring">' + actionButton({ label: jt('team.thread.bring', 'Bring into chat'), size: 'sm', disabled: !enabled,
      title: jt('team.thread.bringTitle', 'Put these replies, with names, in your message box'), dataset: { 'thread-action': 'bring' } })
      + '<span class="team-col-thread__hint">' + escapeHtml(jt('team.thread.bringHint', 'Adds the replies, with names, to your message')) + '</span></div>';
  }

  // `what`: the head's words; `info`: { text } of the root or null; `showable`: Show in chat is offered.
  function rootHtml(what, info, showable) {
    const show = showable ? actionButton({ plain: true, className: 'team-thread-link', label: jt('team.thread.show', 'Show in chat'), dataset: { 'thread-action': 'show' } }) : '';
    const text = info ? cutTo(str(info.text), ROOT_SHOWN_MAX) : ''; // two lines show (CSS); a long turn's text stays out of the page
    return '<div class="team-col-thread__root"><div class="team-col-thread__on"><b>' + escapeHtml(what) + '</b>' + show + '</div>'
      + (text ? '<p class="team-col-thread__excerpt" dir="auto">' + escapeHtml(text) + '</p>' : '') + '</div>';
  }

  // Row 223 closeout (L73, D1 A): one quiet line above the first reply that was new when the thread was opened.
  const newLineHtml = () => '<div class="team-thread__new-line"><span>' + escapeHtml(jt('team.thread.newLine', 'New')) + '</span></div>';

  // ------------------------------------------------------------ files in the reply box

  // The host's refusals of a reply's files, worded for a reply (the reasons table's sentences say "message"); '' for any other.
  function fileRefusal(error) {
    const reason = error && error.reason;
    if (reason === 'attachment_file_invalid') return jt('team.thread.fileInvalid', 'One of the files cannot be sent. Remove it and try again.');
    if (reason === 'image_selection_limit') return jt('team.thread.imagesLimit', 'A reply can carry up to 4 pictures, 5 MB in all.');
    if (reason === 'text_selection_limit') return jt('team.thread.textLimit', 'The text files in a reply can hold about 40,000 characters in all.');
    if (reason === 'attachment_selection_limit') return jt('team.thread.filesLimit', 'A reply can carry up to 4 files.');
    return '';
  }

  // `o`: { stage: { teamId, key (the conversation's), pick(room), upload(file), cancel(uploadId) } (the Project Chat box's calls), redraw() }.
  // Null when the attach module or the stage is missing: the box then has no Attach control.
  function createReplyFiles(o) {
    const attach = lazy('rendererTeamAttach', './renderer-team-attach');
    const stage = o && o.stage;
    if (!attach || !stage || typeof stage.pick !== 'function') return null;
    const route = { upload: (file) => stage.upload(file), cancel: (uploadId) => stage.cancel(uploadId),
      refuse: (type, size) => (!REPLY_TYPES.has(type) ? 'mime_type_unsupported' : type === 'text/plain' && size > REPLY_TEXT_MAX ? 'attachment_size_limit' : '') };
    const helds = new Map(); // root id -> held list, the one used last at the end
    const left = new Map(); // root id -> how many of the last pick were not added
    let gone = false;
    const list = (rootId) => (helds.has(rootId) ? helds.get(rootId).files() : []);
    function heldOf(rootId) {
      let held = helds.get(rootId);
      if (held) { helds.delete(rootId); helds.set(rootId, held); return held; }
      held = attach.createHeld({ teamId: stage.teamId, id: 'thread:' + stage.key + ':' + rootId, route, onChange: o.redraw });
      helds.set(rootId, held);
      while (helds.size > REPLY_ROOTS_MAX) { const [oldId, old] = helds.entries().next().value; old.detach(); helds.delete(oldId); left.delete(oldId); }
      return held;
    }
    return {
      list,
      // The Attach control: greyed with its reason offline and when the reply holds 4.
      buttonHtml(rootId, online) {
        const why = !online ? jt('team.attach.buttonOffline', 'Attach files. Needs the team online')
          : list(rootId).length >= REPLY_FILES_MAX ? jt('team.thread.attachFull', 'Attach files. A reply can carry up to 4 files.') : '';
        return actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: why || jt('team.attach.button', 'Attach files'), title: why || jt('team.conv.attachTitle', 'Attach files or images'),
          disabled: Boolean(why), dataset: { 'thread-action': 'attach' }, trustedHtml: CLIP });
      },
      trayHtml(rootId) {
        const files = list(rootId);
        const more = left.get(rootId) || 0;
        if (!files.length && !more) return '';
        return '<div class="attachment-tray team-staged" role="group" aria-label="' + escapeHtml(jt('team.thread.filesLabel', 'Files for this reply')) + '">'
          + files.map((f) => attach.chipHtml(f, { attr: 'thread-action', retry: false, markUp: true })).join('') + '</div>'
          + (more ? '<p class="team-staged__note" role="status">' + escapeHtml(jtn('team.thread.filesFull', more, {}, 'A reply can carry up to 4 files. {count} was not added.', 'A reply can carry up to 4 files. {count} were not added.')) + '</p>' : '');
      },
      addItems(rootId, items, extraNotAdded = 0) {
        if (gone) return;
        const held = heldOf(rootId);
        const taken = items.slice(0, Math.max(0, REPLY_FILES_MAX - held.files().length));
        left.set(rootId, items.length - taken.length + extraNotAdded);
        if (taken.length) held.add(taken); else o.redraw();
      },
      // Pasted or dropped browser File/Blob objects (or test objects with bytes): same 4-file cap and upload queue as the paperclip.
      addFiles(rootId, fileList) {
        const items = Array.from(fileList || []).filter(Boolean).map((f) => ({
          name: str(f.name), type: str(f.type).toLowerCase(),
          size: Number(f.size) || (f.bytes ? f.bytes.byteLength : 0),
          bytes: f.bytes ? new Uint8Array(f.bytes) : null, blob: f.bytes ? null : f,
        }));
        if (items.length) this.addItems(rootId, items, 0);
      },
      // The file dialog (main caps it at the room left); what comes back is added up to 4, the rest counted in the note.
      async pick(rootId) {
        const room = REPLY_FILES_MAX - list(rootId).length;
        if (room <= 0 || gone) return;
        let answer;
        try { answer = await stage.pick(room); } catch { answer = null; }
        if (gone || !answer || !answer.ok || !Array.isArray(answer.files)) return;
        const items = answer.files.map((f) => ({ name: str(f.name), type: str(f.type).toLowerCase(), size: Number(f.size) || (f.bytes ? f.bytes.length : 0), bytes: f.bytes ? new Uint8Array(f.bytes) : null, blob: null }));
        this.addItems(rootId, items, Number(answer.not_added) || 0);
      },
      remove(rootId, uploadId) { const held = helds.get(rootId); if (held) { left.delete(rootId); held.remove(uploadId); } },
      markUp(rootId, uploadId, control) { helds.get(rootId)?.markUp(uploadId, control, 'thread-action'); },
      startOver(rootId, uploadId, control) { helds.get(rootId)?.startOver(uploadId, control, 'thread-action'); },
      release: (rootId) => (helds.has(rootId) ? helds.get(rootId).release() : null),
      ids: (rootId) => (helds.has(rootId) ? helds.get(rootId).ids() : []),
      clearSent(rootId, sent) { const held = helds.get(rootId); if (held) { left.delete(rootId); held.clearSent(sent); } },
      // Why the reply cannot carry its files yet, or '' (the Project Chat box's words).
      blockReason(rootId) {
        const files = list(rootId);
        const waiting = files.filter((f) => f.state === 'uploading' || f.state === 'waiting').length;
        if (waiting) return jtn('team.attach.blockWaiting', waiting, {}, 'Waiting for {count} file to finish uploading', 'Waiting for {count} files to finish uploading');
        return files.some((f) => f.state === 'failed' || f.state === 'expired') ? jt('team.next.filesFailed', 'Remove the files that did not upload') : '';
      },
      dispose() { gone = true; for (const held of helds.values()) held.discard(); helds.clear(); left.clear(); },
    };
  }

  // ------------------------------------------------------------ mentions

  // Stands in for the conversation's root in `createPaths`, whose listeners sit on that root in the capture phase: the conversation's own
  // picker stops every click on a `[data-team-pick]` inside it, so this one hears its clicks first, at the document.
  function rootOf(el) {
    const doc = el.ownerDocument;
    const heard = [];
    return {
      contains: (node) => el.contains(node),
      querySelector: (selector) => el.querySelector(selector),
      addEventListener(type, handler, capture) {
        const onDoc = type === 'click';
        const fn = onDoc ? (event) => { if (event.target && el.contains(event.target)) handler(event); } : handler;
        heard.push({ type, handler, fn, capture, at: onDoc ? doc : el });
        (onDoc ? doc : el).addEventListener(type, fn, capture);
      },
      removeEventListener(type, handler, capture) {
        const at = heard.findIndex((h) => h.type === type && h.handler === handler && h.capture === capture);
        if (at < 0) return;
        heard[at].at.removeEventListener(type, heard[at].fn, capture);
        heard.splice(at, 1);
      },
    };
  }

  let pickers = 0;
  // `o`: { el (the panel's element), people() ([{ id, name }], Jenny and non-members dropped here), field() (the reply box), shell() (what the list is drawn in),
  // mentioned(person) }. Null when the Project Chat box's picker is not loaded or no list of people is given.
  function createMentions(o) {
    const paths = lazy('rendererTeamProjectPaths', './renderer-team-project-paths');
    if (!paths || typeof o.people !== 'function') return null;
    pickers += 1;
    const asRoot = rootOf(o.el);
    const picker = paths.createPaths({ root: asRoot, teamId: '', projectId: 'thread-' + pickers, projectName: () => '', off: false, files: () => false, call: async () => null, field: o.field, shell: o.shell,
      people: () => (o.people() || []).filter((p) => p && typeof p.id === 'string' && p.id.startsWith('member_') && typeof p.name === 'string' && p.name), mentioned: o.mentioned });
    return { dispose() { picker.dispose(); } };
  }

  // ------------------------------------------------------------ menus, clipboard, paste/drop, drafts (C9)

  const displayText = (text, nameOf) => str(text).replace(WIRE_MENTION, (_m, id) => (id === 'jenny' ? '@Jenny' : id === 'channel' ? '@channel' : '@' + nameIn(nameOf, id)));
  function dayOf(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n, i) => String(n).padStart(i ? 2 : 4, '0')).join('-');
  }
  function quoteReply({ reply, where, nameOf, timeText, textOverride }) {
    const by = reply && reply.author && reply.author.kind === 'member' ? str(reply.author.member_id) : '';
    const name = nameIn(nameOf, by);
    const date = dayOf(reply && reply.created_at) || (typeof timeText === 'function' ? str(timeText(reply && reply.created_at)) : '');
    const raw = typeof textOverride === 'string' ? textOverride : displayText(reply && reply.text, nameOf);
    const actions = lazy('rendererTeamMessageActions', './renderer-team-message-actions');
    if (actions && typeof actions.buildQuote === 'function') return actions.buildQuote({ name, where: str(where), date, text: raw });
    const head = '> **' + name + '**' + [str(where), date].filter(Boolean).map((p) => ', ' + p).join('');
    const body = raw.replace(TEAM_TOKEN, '').replace(/[ \t]+$/gmu, '').trim();
    return [head].concat(body ? body.split(/\r\n|\r|\n/u).map((l) => '> ' + l) : []).join('\n');
  }

  async function writeClipboard(doc, text) {
    if (!text) return false;
    const win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
    const shellClip = win && win.jennyShell && win.jennyShell.clipboard;
    try {
      if (shellClip && typeof shellClip.writeText === 'function') { await shellClip.writeText(text); return true; }
      if (win && win.navigator && win.navigator.clipboard && typeof win.navigator.clipboard.writeText === 'function') { await win.navigator.clipboard.writeText(text); return true; }
    } catch (_error) { return false; }
    return false;
  }

  function createToast({ host, doc, timers }) {
    const set = timers && typeof timers.set === 'function' ? timers.set : setTimeout;
    const clear = timers && typeof timers.clear === 'function' ? timers.clear : clearTimeout;
    let active = null;
    return {
      say(text) {
        if (!text) return;
        if (active) { clear(active.timer); active.el.remove(); }
        const node = doc.createElement('div');
        node.className = 'team-copied';
        node.innerHTML = '<div class="inv-toast" role="status" aria-live="polite"><div class="inv-toast__body"><div class="inv-toast__message" dir="auto">' + escapeHtml(text) + '</div></div></div>';
        host.appendChild(node);
        const mine = { el: node, timer: 0 };
        mine.timer = set(() => { node.remove(); if (active === mine) active = null; }, TOAST_MS);
        active = mine;
      },
      dispose() { if (active) { clear(active.timer); active.el.remove(); active = null; } },
    };
  }

  // Full all-member menu for every live (non-deleted) side-thread reply.
  function replyMenuItems({ reply, rowEl, writer, own, nameOf, copy, copySource, bringOne, saveDecisionItem, openEdit, askDelete }) {
    const raw = displayText(reply.text, nameOf);
    const body = rowEl && rowEl.querySelector('.team-msg__text');
    const plain = (body ? body.textContent.trim() : '') || raw;
    const empty = raw.trim() ? '' : jt('team.actions.nothing', 'There is nothing to copy yet.');
    const off = (why) => (why ? { disabled: true, description: why } : {});
    const bringWhy = !writer ? jt('team.actions.reader', 'Only writers and admins can do this here.') : empty;
    const items = [
      { value: 'copy', label: jt('team.actions.copy', 'Copy'), ...off(empty), action: () => copy(plain, jt('team.conv.copied', 'Copied')) },
      { value: 'copy-markdown', label: jt('team.actions.copyMarkdown', 'Copy as Markdown'), ...off(empty), action: () => copy(raw, jt('team.conv.copied', 'Copied')) },
      { value: 'copy-source', label: jt('team.message.copyWithSource', 'Copy with source'), ...off(empty), action: () => copySource(reply) },
      { value: 'bring', label: jt('team.thread.bring', 'Bring into chat'), ...off(bringWhy), action: () => bringOne(reply) },
    ];
    if (saveDecisionItem) items.push(saveDecisionItem);
    if (writer && own) {
      items.push({ separator: true },
        { value: 'edit', label: jt('team.acts.edit', 'Edit'), action: () => openEdit(reply.id) },
        { value: 'delete', label: jt('team.acts.delete', 'Delete'), action: () => askDelete(reply.id) });
    }
    return items;
  }

  // Right-click menu on a Thread-list entry row.
  function listMenuItems({ hasRoot, canShow, preview, onOpen, onShow, onCopy }) {
    const jumpWhy = !canShow ? jt('team.thread.jumpUnavailable', 'Not available in this view.') : !hasRoot ? jt('team.thread.earlierUnavailable', 'This earlier message is not loaded yet.') : '';
    const copyWhy = preview ? '' : jt('team.actions.nothing', 'There is nothing to copy yet.');
    return [
      { value: 'open', label: jt('team.thread.menuOpen', 'Open thread'), action: onOpen },
      { value: 'jump', label: jt('team.thread.menuJump', 'Jump to message'), ...(jumpWhy ? { disabled: true, description: jumpWhy } : {}), action: onShow },
      { value: 'copy-preview', label: jt('team.thread.menuCopyPreview', 'Copy preview'), ...(copyWhy ? { disabled: true, description: copyWhy } : {}), action: () => onCopy(preview) },
    ];
  }

  // Paste images (when text/plain is empty) and drag-drop files onto the side-thread panel.
  function createDropIntake({ host, el, ready, online, onFiles, onOffline }) {
    const doc = el.ownerDocument;
    let depth = 0;
    let overlay = null;
    const hasFiles = (e) => {
      const dt = e.dataTransfer;
      if (!dt) return false;
      const types = dt.types;
      return Boolean((types && Array.prototype.indexOf.call(types, 'Files') >= 0) || (dt.files && dt.files.length > 0));
    };
    function showOverlay(on) {
      if (!on) { if (overlay) { overlay.remove(); overlay = null; } return; }
      if (!overlay) { overlay = doc.createElement('div'); overlay.className = 'team-drop'; overlay.setAttribute('aria-hidden', 'true'); el.appendChild(overlay); }
      const up = online();
      overlay.dataset.blocked = String(!up);
      overlay.innerHTML = '<div class="team-drop__words"><strong>' + escapeHtml(up ? jt('team.thread.dropTitle', 'Drop to attach to this reply') : jt('team.attach.dropOffline', 'Files need the team online')) + '</strong>'
        + (up ? '<span>' + escapeHtml(jt('team.thread.dropLine', 'PNG, JPEG, WebP or text, up to 4 files.')) + '</span>' : '') + '</div>';
    }
    function take(files) { if (!online()) { onOffline(); return; } onFiles(files); }
    const onPaste = (event) => {
      if (!ready()) return;
      const t = event.target;
      if (!t || !t.classList || !t.classList.contains('team-composer__input') || !el.contains(t)) return;
      const cd = event.clipboardData;
      const files = cd && cd.files && cd.files.length ? Array.from(cd.files)
        : cd && cd.items ? Array.from(cd.items).filter((i) => i && i.kind === 'file').map((i) => (typeof i.getAsFile === 'function' ? i.getAsFile() : null)).filter(Boolean) : [];
      if (!files.length) return;
      const plain = typeof cd.getData === 'function' ? cd.getData('text/plain') : '';
      if (plain && plain.trim()) return;
      event.preventDefault();
      take(files);
    };
    const onDragEnter = (event) => { if (!ready() || !hasFiles(event)) return; event.preventDefault(); depth += 1; if (depth === 1) showOverlay(true); };
    const onDragOver = (event) => { if (!ready() || !hasFiles(event)) return; event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = online() ? 'copy' : 'none'; };
    const onDragLeave = (event) => { if (!ready() || !hasFiles(event)) return; depth = Math.max(0, depth - 1); if (!depth) showOverlay(false); };
    const onDrop = (event) => { if (!ready() || !hasFiles(event)) return; event.preventDefault(); depth = 0; showOverlay(false); take(Array.from((event.dataTransfer && event.dataTransfer.files) || [])); };
    const bound = [['paste', onPaste], ['dragenter', onDragEnter], ['dragover', onDragOver], ['dragleave', onDragLeave], ['drop', onDrop]];
    for (const [type, fn] of bound) host.addEventListener(type, fn);
    return { dispose() { for (const [type, fn] of bound) host.removeEventListener(type, fn); showOverlay(false); depth = 0; } };
  }

  // Persisted Side-Thread drafts: uses `rendererTeamProjectDrafts` (`projectDraftGet`/`projectDraftSet`, key `sessionId + ':thread:' + rootId`)
  // when a draft bridge is given, mirrors bounded local drafts in localStorage when a session is known, and falls back cleanly to in-memory Map.
  function createThreadDrafts({ sessionId = '', teamId = '', call = null, timers = null, doc = null } = {}) {
    const draftsMod = lazy('rendererTeamProjectDrafts', './renderer-team-project-drafts');
    const clockTimers = timers || { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) };
    const memory = new Map();
    const controllers = new Map();
    const keyOf = (rootId) => (sessionId ? sessionId + ':thread:' + rootId : rootId);
    const lsKey = (rootId) => (teamId && sessionId ? teamId + '|' + sessionId + ':thread:' + rootId : '');
    const storage = () => { try { return ((doc && doc.defaultView) || globalThis.window)?.localStorage || null; } catch { return null; } };
    function readStore() {
      const s = storage();
      if (!s) return null;
      try { const raw = JSON.parse(s.getItem(DRAFT_STORE_KEY) || 'null'); return raw && raw.v === 1 && raw.drafts && typeof raw.drafts === 'object' ? raw.drafts : {}; } catch { return null; }
    }
    function writeStore(fullKey, text) {
      if (!fullKey) return;
      const s = storage();
      const map = readStore();
      if (!s || !map) return;
      delete map[fullKey];
      if (text) map[fullKey] = text.slice(0, DRAFT_TEXT_MAX);
      const entries = Object.entries(map).slice(-DRAFTS_MAX);
      try { s.setItem(DRAFT_STORE_KEY, JSON.stringify({ v: 1, drafts: Object.fromEntries(entries) })); } catch { /* quota or blocked */ }
    }
    function ctrlOf() { return null; } // side-thread keys carry `:thread:` which host `isSessionId` rejects; persist via bounded localStorage + memory Map
    return {
      get(rootId) {
        const key = keyOf(rootId);
        if (memory.has(key)) return memory.get(key) || '';
        const fk = lsKey(rootId);
        if (fk) { const map = readStore(); if (map && typeof map[fk] === 'string' && map[fk]) { memory.set(key, map[fk]); return map[fk]; } }
        return '';
      },
      set(rootId, text, immediate = false) {
        const value = str(text);
        const key = keyOf(rootId);
        const c = ctrlOf(rootId);
        if (c) c.save(value, immediate);
        else if (value) { memory.delete(key); memory.set(key, value); while (memory.size > DRAFTS_MAX) memory.delete(memory.keys().next().value); }
        else memory.delete(key);
        writeStore(lsKey(rootId), value);
      },
      clear(rootId) { this.set(rootId, '', true); },
      restore(rootId, apply) {
        const c = ctrlOf(rootId);
        if (c) void c.restore((text) => { writeStore(lsKey(rootId), text); apply(text); });
      },
      dispose() {
        for (const c of controllers.values()) c.dispose();
        controllers.clear();
        memory.clear();
      },
    };
  }

  // Save-as-decision adapter for side-thread replies: honors custom `o.saveDecision` or mounts `rendererTeamDecisionSave`.
  function createThreadDecisions({ o, el, teamId, sessionId, writer, rootOf, infoOf, redraw, say, focusRow }) {
    const projectOf = () => {
      if (o.project && o.project.id) return { id: str(o.project.id), name: str(o.project.name) };
      if (!teamId || !sessionId) return null;
      const ps = lazy('rendererTeamProjectStore', './renderer-team-project-store')?.getProjectStore?.();
      const conv = (ps?.team?.(teamId)?.conversations || []).find((c) => c && c.session_id === sessionId);
      const proj = conv ? ps?.project?.(teamId, conv.project_id) : null;
      return proj ? { id: str(proj.id), name: str(proj.name) } : null;
    };
    const mod = typeof o.saveDecision === 'function' ? null : lazy('rendererTeamDecisionSave', './renderer-team-decision-save');
    const call = (method, payload) => {
      if (typeof o.projectCall === 'function') return o.projectCall(method, payload);
      const ps = lazy('rendererTeamProjectStore', './renderer-team-project-store')?.getProjectStore?.();
      return teamId && ps?.call ? ps.call(method, { team_id: teamId, ...payload }) : o.call(method, payload);
    };
    const ctrl = mod && (o.project || (teamId && sessionId))
      ? mod.createDecisionSave({ root: el, call, errorText: o.errorText, redraw, say, focusRow }) : null;
    return {
      html: (id) => (ctrl ? ctrl.html(id) : ''),
      item(reply) {
        if (typeof o.saveDecision === 'function') {
          const why = writer() ? '' : jt('team.actions.reader', 'Only writers and admins can do this here.');
          return { value: 'save-decision', label: jt('team.decision.save', 'Save as decision'), ...(why ? { disabled: true, description: why } : {}), action: () => o.saveDecision(reply, infoOf()) };
        }
        const project = ctrl ? projectOf() : null;
        if (!project) return null;
        const root = rootOf();
        const ref = /^sess_[A-Za-z0-9_-]{1,123}$/u.test(sessionId) && root && /^[A-Za-z0-9_-]{1,128}$/u.test(root.id) ? { kind: 'turn', session_id: sessionId, message_id: root.id } : undefined;
        return ctrl.menuItem({ project, writer: writer(), open: () => ctrl.open({ key: reply.id, project, ref, text: reply.text, nameOf: o.nameOf }) });
      },
      dispose() { if (ctrl) ctrl.dispose(); },
    };
  }

  // D2 A selection/link/code wrapper over a reply's row menu items.
  function resolveReplyMenuItems({ event, doc, reply, rowItems, copyText, copySource }) {
    const fb = event ? lazy('rendererTeamContextFallback', './renderer-team-context-fallback') : null;
    const sel = fb?.buildSelectionOrTargetItems?.({ event, doc, copyText: (text) => copyText(text, jt('team.conv.copied', 'Copied')),
      copyWithSource: (selected) => copySource(reply, selected), rowItems, rowMenuLabel: jt('team.acts.label', 'Message actions') });
    return sel && sel.length ? sel : rowItems;
  }

  return { EXCERPT_MAX, REPLY_FILES_MAX, fileRefusal, createReplyFiles, firstLine, cutTo, excerpt, versionsHtml, withTip, editHtml, confirmHtml, createDeleteConfirm, moreHtml, micHtml, boxHtml, bringHtml, rootHtml, newLineHtml, createMentions,
    quoteReply, writeClipboard, createToast, replyMenuItems, listMenuItems, createDropIntake, createThreadDrafts, createThreadDecisions, resolveReplyMenuItems };
});
