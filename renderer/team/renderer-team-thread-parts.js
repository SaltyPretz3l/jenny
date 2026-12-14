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

  const REPLY_FILES_MAX = 4; // the host's LIMITS.THREAD_REPLY_ATTACHMENTS_MAX (tests/renderer-team-host-bounds.test.js)
  const REPLY_ROOTS_MAX = 8; // threads whose staged files this panel holds at once
  const REPLY_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'text/plain']); // what the Project Chat box takes (renderer-team-project-queue.js)
  const REPLY_TEXT_MAX = 1_000_000;
  const CLIP = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 7.6 8.1 12.5a3.2 3.2 0 0 1-4.6-4.6l5.3-5.3a2.1 2.1 0 0 1 3 3L6.6 10.8a1.1 1.1 0 0 1-1.5-1.5l4.6-4.6"/></svg>';
  const EXCERPT_MAX = 4000;
  const HEAD_MAX = 80; // the root's first line in the excerpt's header
  const ROOT_SHOWN_MAX = 600; // the root's text under the panel's head
  const DOTS = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></svg>'; // renderer-team-message-actions.js
  const AUTHOR = '<span class="team-msg__author" dir="auto">';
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

  function versionsHtml(reply, timeText) {
    const edits = (Array.isArray(reply.edits) ? reply.edits : []).filter((e) => e && typeof e.text === 'string')
      .slice().sort((a, b) => row.toMs(b.edited_at) - row.toMs(a.edited_at));
    return '<ol class="team-col-thread__versions">' + edits.map((e) => '<li><time datetime="' + escapeHtml(String(e.edited_at || '')) + '">' + escapeHtml(timeText(e.edited_at)) + '</time> '
      + '<span dir="auto">' + escapeHtml(e.text) + '</span></li>').join('') + '</ol>';
  }

  // The name's tooltip, as renderer-team-project-rows.js `meta()` draws it.
  function withTip(inner, who, role) {
    if (who.former || !inner.includes(AUTHOR)) return inner;
    const tip = role ? jt('team.conv.nameRole', '{name} · {role}', { name: who.name, role }) : who.name;
    return inner.replace(AUTHOR, () => '<span class="team-msg__author" dir="auto" title="' + escapeHtml(tip) + '">');
  }

  function editHtml(note) {
    const button = (label, act, variant = 'ghost') => actionButton({ label, size: 'sm', variant, className: 'team-foot-btn', dataset: { 'team-msg-action': act } });
    return '<div class="team-edit"><textarea class="team-edit__input" rows="2" dir="auto" aria-label="' + escapeHtml(jt('team.edit.label', 'Edit message')) + '"></textarea>'
      + '<div class="team-edit__bar"><span class="team-edit__hint" role="status">' + escapeHtml(note || jt('team.edit.hint', 'Enter to save · Esc to cancel')) + '</span>'
      + button(jt('settings.team.cancel', 'Cancel'), 'edit-cancel') + button(jt('team.edit.save', 'Save'), 'edit-save', 'primary') + '</div></div>';
  }

  function confirmHtml(busy) {
    const ask = jt('team.thread.deleteConfirm', 'Delete this reply? This cannot be undone.');
    return '<span class="team-confirm" role="group" aria-label="' + escapeHtml(ask) + '">' + escapeHtml(ask)
      + actionButton({ label: jt('team.out.delete', 'Delete'), size: 'sm', variant: 'danger', className: 'team-foot-btn', disabled: busy, dataset: { 'team-msg-action': 'delete-confirm' } })
      + actionButton({ label: jt('settings.team.cancel', 'Cancel'), size: 'sm', variant: 'ghost', className: 'team-foot-btn', dataset: { 'team-msg-action': 'delete-cancel' } }) + '</span>';
  }

  function moreHtml() {
    const label = jt('team.acts.more', 'More actions');
    return actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: label, title: label, ariaHaspopup: 'menu', tabIndex: -1, dataset: { 'team-msg-action': 'more' }, trustedHtml: DOTS });
  }

  // `offline`: the team is not online; `note`: the hint line's words (a refusal), else the keys; `files`: { button, tray } of `createReplyFiles`, or none.
  function boxHtml(offline, note, posting, files) {
    const off = offline ? jt('team.thread.offline', 'Replies need the team online') : '';
    const label = jt('team.thread.placeholder', 'Reply in thread');
    return '<div class="team-col-thread__box"><div class="team-composer">' + (files ? files.tray : '') + '<div class="team-composer__field"><textarea class="team-composer__input" dir="auto" rows="1" aria-label="'
      + escapeHtml(label) + '" placeholder="' + escapeHtml(label) + '"' + (offline ? ' disabled title="' + escapeHtml(off) + '"' : '') + '></textarea></div>'
      + '<div class="team-composer__bar"><div>' + (files ? files.button : '') + '<span class="team-composer__hint" dir="auto" role="status">' + escapeHtml(note || jt('team.thread.hint', 'Enter replies · Shift+Enter adds a line')) + '</span></div>'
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
          + files.map((f) => attach.chipHtml(f, { attr: 'thread-action', retry: false })).join('') + '</div>'
          + (more ? '<p class="team-staged__note" role="status">' + escapeHtml(jtn('team.thread.filesFull', more, {}, 'A reply can carry up to 4 files. {count} was not added.', 'A reply can carry up to 4 files. {count} were not added.')) + '</p>' : '');
      },
      // The file dialog (main caps it at the room left); what comes back is added up to 4, the rest counted in the note.
      async pick(rootId) {
        const room = REPLY_FILES_MAX - list(rootId).length;
        if (room <= 0 || gone) return;
        let answer;
        try { answer = await stage.pick(room); } catch { answer = null; }
        if (gone || !answer || !answer.ok || !Array.isArray(answer.files)) return;
        const held = heldOf(rootId);
        const items = answer.files.map((f) => ({ name: str(f.name), type: str(f.type).toLowerCase(), size: Number(f.size) || (f.bytes ? f.bytes.length : 0), bytes: f.bytes ? new Uint8Array(f.bytes) : null, blob: null }));
        const taken = items.slice(0, Math.max(0, REPLY_FILES_MAX - held.files().length));
        left.set(rootId, items.length - taken.length + (Number(answer.not_added) || 0));
        if (taken.length) held.add(taken); else o.redraw();
      },
      remove(rootId, uploadId) { const held = helds.get(rootId); if (held) { left.delete(rootId); held.remove(uploadId); } },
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

  return { EXCERPT_MAX, REPLY_FILES_MAX, fileRefusal, createReplyFiles, firstLine, cutTo, excerpt, versionsHtml, withTip, editHtml, confirmHtml, moreHtml, boxHtml, bringHtml, rootHtml, newLineHtml, createMentions };
});
