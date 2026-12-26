/* Team tab: a shared conversation's log drawn as a channel (row 171). Every member message is a #team row
 * (renderer-team-message-row.js `rowInnerHtml`: avatar, name, time, Markdown body, runs of one author within 5 minutes
 * grouped, day dividers), and Jenny has one row per turn (renderer-team-project-timeline.js `groupTurns`): her avatar,
 * her name with the "model" tag, the turn's last text as the body, and under it the controller's steps and working line
 * (the row's `after` slot, row 221 C3: what she said, then what she did). The hover toolbar has Copy on a row with saved text and "Show work" on Jenny's rows.
 *
 * Row 223 C9 (D3 A): a teammate's message (`kind: 'team_message'`) is #team's row: its mentions, "edited", the deleted line
 * that keeps its place, the reaction chips and the toolbar's smiley (`marks(message)`: #team's renderer-team-marks.js parts,
 * handed in by the controller). A prompt row (a member's message that asked Jenny) always shows its name, followed by the small
 * grey word "asked Jenny" in the "model" tag's style; a teammate's message carries nothing. The name's tooltip says
 * "{name} · {project role}" (`roleOf(memberId)`: the role's word, or '').
 *
 * Row 223 Phase 2 (D2 A): `threads()` is the conversation's column (renderer-team-project-side.js). A row that can hold a
 * side-thread (a teammate message, a prompt, a Jenny turn with its `turn_id`) shows #team's "N replies, last HH:MM" link
 * once its thread has replies, and a writer's toolbar starts with Reply in thread.
 *
 * Keyboard (C10.1): the rows are one tab stop with a roving index, as the #team timeline's are: `rove(scroll)` leaves
 * exactly one `.team-msg` at tabindex 0 (the one the reader was on, else the last), `key(event, scroll)` moves it with
 * the arrow keys, Home and End, `note(event, scroll)` follows a click or a Tab into a row. The toolbar's buttons are
 * tab stops of their own row (the toolbar shows while the row has the focus), and the Menu key or Shift+F10 on the
 * row opens the message menu (renderer-team-project-actions.js): Branch, Regenerate, Edit and resend.
 *
 * Text from the host is untrusted: names are cleaned of control, bidi and zero-width characters and escaped; a body
 * reaches the page only through the `markdown` the controller passes (the app's sanitized rendering). The turn's line
 * (`leadOf`, drawn under the text) and `foot` come from the controller as trusted markup. Each row's markup is kept by its id while what it draws stays the same,
 * and each body's Markdown by its text, so a line that ticks every second does not render the text again. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-message-row'), require('./renderer-team-project-timeline'));
    return;
  }
  root.rendererTeamProjectRows = factory(root.rendererTeamMessageRow, root.rendererTeamProjectTimeline);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (row, tl) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;

  // The inventory's button builder: the app's global, or under Node the module at first use (the app's `require` throws).
  let nodeButton;
  const actionButton = (o) => ((globalThis.inventory || 0).actionButton || nodeButton || (nodeButton = require('../inventory/action-button')))(o);

  const COPY_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5v-7a1 1 0 0 1 1-1h7"/></svg>';
  const WORK_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="9" rx="1.5"/><path d="M9.5 3.5v9"/></svg>';
  const DOTS_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></svg>';
  const SEP = '\u0000';
  const SEGMENT_GAP = '\n\n';
  const rowKey = (el) => (el.dataset.turnId ? 't:' + el.dataset.turnId : 'm:' + (el.dataset.messageId || ''));

  const str = (v) => (typeof v === 'string' ? v : '');
  const when = (v) => (typeof v === 'string' || typeof v === 'number' ? v : '');

  const TEAM = 'team_message';

  // `nameOf(memberId)`: the person's name ('' when not on the team); `markdown(text, mentions)`: the app's sanitized rendering;
  // `timeText(value)` and `dayLabel(dayKey)`: the #team row's words for a time and a day; `roleOf(memberId)`: the project role's
  // word ('' when unknown); `marks(message)`: a teammate message's { chips, pin, note, sig, smiley } (null: none); `online()`.
  const NO_THREADS = { rootOfItem: () => null, threadOf: () => null, mayReply: () => false, replyButton: () => '' };
  // `refChips`: { rowHtml(message) } (renderer-team-project-refs.js), the chips under a sent teammate message, or null.
  // `files`: { html(ownerKey, attachments) } (renderer-team-project-attachments.js), the files of a sent ask, under its text, or null.
  function createRows({ nameOf, avatarOf = () => null, markdown, liveMarkdown = markdown, timeText, dayLabel, roleOf = () => '', marks = () => null, online = () => true, threads = () => NO_THREADS, refChips = null, files = null, versionsOpen = () => false }) {
    const cache = new Map(); // 'm:' or 't:' + id -> { key, html }
    const bodies = new Map(); // the same key -> { text, html }
    const leadBodies = new Map(); // turn key -> { text, html }
    let active = ''; // the key of the row that holds the tab stop
    const nameFor = (id) => tl.clean(nameOf(id), 64);

    // As renderer-team-channels.js resolves an author, with the person's name ("Maya", not "You", as #team).
    function author(a) {
      if (a && a.kind === 'jenny') return { name: jt('team.conv.jenny', 'Jenny'), initial: 'J', jenny: true, avatarIcon: null, avatarColor: null, avatarKey: '' };
      const id = a && str(a.member_id) ? a.member_id : '';
      const name = id ? nameFor(id) : '';
      if (!name) return { name: jt('team.chat.formerMember', 'Former member'), initial: '', former: true, avatarIcon: null, avatarColor: null, avatarKey: '' };
      const av = typeof avatarOf === 'function' ? avatarOf(id) : null;
      const avatarIcon = (av && av.icon) || null;
      const avatarColor = (av && av.color) || null;
      const avatarKey = avatarIcon || avatarColor ? (avatarIcon || '') + ':' + (avatarColor || '') : '';
      return { name, initial: Array.from(name)[0] || '', avatarIcon, avatarColor, avatarKey };
    }
    const ctx = { author, nameOf: nameFor, get online() { return online(); } };

    // An item as the row `rowInnerHtml` draws: the host message's `content` and `timestamp` as `text` and `created_at`.
    const spokenWords = (text) => row.spokenText({ author: { kind: 'jenny' }, text });
    function shape(item, bodyOf, toolsRunningOf) {
      const side = threads() || NO_THREADS;
      const root = side.rootOfItem(item);
      const count = root ? side.threadOf(root.id) : null;
      const replies = count || { reply_count: 0 };
      const thread = root ? { root, reply: side.mayReply() } : null;
      if (item.kind === 'turn') {
        const messages = Array.isArray(item.messages) ? item.messages : [];
        const live = typeof bodyOf === 'function' ? bodyOf(item) : null;
        const isLive = typeof live === 'string';
        const runningTools = typeof toolsRunningOf === 'function' && Boolean(toolsRunningOf(item));
        const text = isLive ? live : str(item.text);
        let leadIn = '';
        let finalText = text;
        if (runningTools && text) {
          leadIn = text;
          finalText = '';
        } else if (!isLive) {
          const segs = typeof item.leadIn === 'string' && typeof item.finalText === 'string' ? item : tl.spokenSegments(messages, { running: item.status === 'running' });
          if (segs.leadIn) { leadIn = segs.leadIn; finalText = segs.finalText; }
        } else if (item.leadIn && text === item.leadIn) {
          leadIn = item.leadIn;
          finalText = '';
        } else if (item.leadIn && text.startsWith(item.leadIn + SEGMENT_GAP)) {
          leadIn = item.leadIn;
          finalText = text.slice(item.leadIn.length + SEGMENT_GAP.length);
        } else if (item.tools > 0 && item.text && text === item.text && item.status === 'running') {
          leadIn = item.text;
          finalText = '';
        } else if (item.tools > 0 && item.text && text.startsWith(item.text + SEGMENT_GAP)) {
          leadIn = item.text;
          finalText = text.slice(item.text.length + SEGMENT_GAP.length);
        }
        // Copy reads the saved turn (by its last saved words: the controller copies all of them), not a live stream's.
        const spoken = text && text === item.text ? tl.spokenOf(messages).pop() : null;
        return { key: 't:' + str(item.id), id: str(item.id), attr: 'data-turn-id', turn: true, team: false, asked: false, mentions: [], live: isLive, leadIn, finalText: isLive ? finalText : spokenWords(finalText), copyId: spoken ? str(spoken.id) : '', thread,
          message: { id: str(item.id), author: { kind: 'jenny' }, created_at: when((messages[0] || {}).timestamp) || when(item.startedAt), text: isLive ? text : spokenWords(text), ...replies } };
      }
      const m = item.message;
      const team = m.kind === TEAM;
      const deleted = team && m.deleted && typeof m.deleted === 'object' ? { by: str(m.deleted.by), at: when(m.deleted.at) } : null;
      const text = deleted ? '' : str(m.content);
      const by = m.author && m.author.kind === 'member' ? str(m.author.member_id) : '';
      const mentions = team && Array.isArray(m.mentions) ? m.mentions.filter((id) => typeof id === 'string') : [];
      return { key: 'm:' + str(m.id), id: str(m.id), attr: 'data-message-id', turn: false, copyId: text ? str(m.id) : '', team, asked: !team && m.role === 'user', mentions, raw: m, thread,
        edited: !team && m.role === 'user' ? when(m.prompt_edited_at) : '',
        message: { id: str(m.id), author: { kind: 'member', member_id: by }, created_at: when(m.timestamp), text, ...replies,
          ...(team && !deleted && m.edited_at ? { edited_at: when(m.edited_at) } : {}), ...(deleted ? { deleted } : {}) } };
    }

    function leadBody(key, leadIn, live) {
      if (!leadIn) return '';
      const hit = leadBodies.get(key);
      if (hit && hit.text === leadIn) return hit.html;
      const html = String((live ? liveMarkdown(leadIn) : markdown(leadIn, [])) || '');
      leadBodies.set(key, { text: leadIn, html });
      return html;
    }
    // A question changed with "Edit and resend": #channel's quiet word after its text. No earlier version is kept to open.
    function editedMark(html, at) {
      const mark = ' <span class="team-msg__time" title="' + escapeHtml(jt('team.conv.editedAt', 'Edited {time}', { time: timeText(at) })) + '">'
        + escapeHtml(jt('team.chat.edited', 'edited')) + '</span>';
      return /<\/p>\s*$/.test(html) ? html.replace(/<\/p>\s*$/, mark + '</p>') : html + mark;
    }
    const leadCountOf = (leadIn) => (leadIn ? leadIn.split(/\n{2,}/).filter((p) => p.trim()).length : 0);

    function body(key, text, live, mentions = [], leadIn = '', finalText = '', separateLead = false) {
      const target = separateLead ? finalText : text;
      if (!target) return { html: '', rev: 0 };
      const split = !separateLead && Boolean(leadIn && finalText);
      const seen = (split ? leadIn + '\u0001' + finalText : target) + (mentions.length ? SEP + mentions.join(',') : '') + row.ticketKey(target);
      const hit = bodies.get(key);
      if (hit && hit.text === seen) return hit;
      const render = (src) => String((live ? liveMarkdown(src) : markdown(src, mentions)) || '');
      const html = split ? '<div class="team-msg__lead-in">' + render(leadIn) + '</div>' + render(finalText) : render(target);
      const entry = { text: seen, html, rev: (hit ? hit.rev : 0) + 1 };
      bodies.set(key, entry);
      return entry;
    }
    // The name's tooltip ("Dot · Writer") and, on a prompt row, the "asked Jenny" tag after the name (row 223 D3 A), drawn by the row builder (L41).
    function tags(s, who, role) {
      if (s.turn || who.former) return null;
      return { title: role ? jt('team.conv.nameRole', '{name} · {role}', { name: who.name, role }) : who.name, tag: s.asked ? jt('team.conv.askedJenny', 'asked Jenny') : '' };
    }

    function actsHtml(s, mark) {
      const copyLabel = jt('team.conv.copy', 'Copy message');
      const workLabel = jt('team.turn.showWorkTitle', 'Show Jenny’s work');
      const moreLabel = jt('team.acts.more', 'More actions');
      const work = s.turn ? actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: workLabel, title: workLabel,
        dataset: { 'project-action': 'turn-open', 'turn-id': s.id }, trustedHtml: WORK_ICON }) : '';
      const copy = s.copyId ? actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: copyLabel, title: copyLabel,
        dataset: { 'project-action': 'copy', 'message-id': s.copyId }, trustedHtml: COPY_ICON }) : '';
      const smiley = mark && !s.message.deleted ? mark.smiley || '' : '';
      const reply = s.thread && s.thread.reply ? (threads() || NO_THREADS).replyButton(s.thread.root) : '';
      const more = !s.message.deleted ? actionButton({ plain: true, className: 'team-icon-btn', ariaLabel: moreLabel, title: moreLabel,
        ariaHaspopup: 'menu', ariaExpanded: false, dataset: s.turn ? { 'project-action': 'row-menu', 'turn-id': s.id } : { 'project-action': 'row-menu', 'message-id': s.id },
        trustedHtml: DOTS_ICON }) : '';
      if (!reply && !work && !copy && !smiley && !more) return '';
      return '<div class="team-acts" role="toolbar" aria-label="' + escapeHtml(jt('team.acts.label', 'Message actions')) + '">' + reply + smiley + work + copy + more + '</div>';
    }

    // Row 259 D3 B: inline Markdown edit history under the message body, toggled by clicking `(edited)`.
    function histHtml(s, open) {
      if (!open || !s.team || s.message.deleted) return '';
      const edits = Array.isArray(s.raw && s.raw.edits) ? s.raw.edits.filter((e) => e && typeof e.text === 'string').slice(-20).reverse() : [];
      if (!edits.length) return '';
      const heading = jt('team.hist.count', 'Earlier versions ({count})', { count: edits.length });
      const items = edits.map((e) => '<div class="team-ver"><div class="team-ver__when">' + escapeHtml(timeText(e.edited_at))
        + '</div><div class="team-ver__text chat-bubble-markdown" dir="auto">' + String(markdown(e.text, s.mentions) || '') + '</div></div>').join('');
      return '<div class="team-inline-hist" role="region" aria-label="' + escapeHtml(heading) + '"><div class="team-inline-hist__head">'
        + escapeHtml(heading) + '</div><p class="team-inline-hist__note">'
        + escapeHtml(jt('team.hist.audience', 'Everyone who can read this conversation can see these.')) + '</p>' + items + '</div>';
    }
    function withEditedExpanded(html, open) {
      return html.replace(/<button\b[^>]*class="team-msg__edited"[^>]*>/, (tag) => tag.replace(/ aria-haspopup="dialog"/, '')
        .replace(/ aria-expanded="(?:true|false)"/, '').replace(/>$/, ' aria-expanded="' + Boolean(open) + '">'));
    }

    return {
      // The whole log: `items` from groupTurns (and the controller's own member items); `beforeOf(item, speech)` /
      // `afterOf(item, speech)` (or legacy `leadOf(item)`), `footOf(item)`: trusted markup or ''; `bodyOf(item)`: a
      // turn's text to show instead of its saved one (the live stream's), or null; `toolsRunningOf(item)`: true while a
      // tool is actively running; `streamKeyOf(item)`: stable token while incremental live streaming owns `.team-msg__text`;
      // `after`: the item drawn just before these in another region (its day and run carry on, no divider repeats).
      html(items, { beforeOf, afterOf, leadOf, footOf, bodyOf, toolsRunningOf, streamKeyOf, after } = {}) {
        const splitSlots = typeof beforeOf === 'function' || typeof afterOf === 'function';
        let out = '';
        let prev = null;
        let prevAsked = false;
        let day = '';
        if (after && (after.kind === 'turn' || (after.kind === 'member' && after.message))) {
          const was = shape(after, null, null);
          prev = was.message;
          prevAsked = was.asked;
          day = row.dayKey(prev.created_at);
        }
        for (const item of Array.isArray(items) ? items : []) {
          // Row 172: a quiet line (who changed Jenny's model or tools), the controller's trusted markup; the next row starts a run.
          if (item && item.kind === 'note') {
            const noteDay = row.dayKey(item.at);
            if (noteDay && noteDay !== day) { out += '<div class="team-day" role="separator">' + escapeHtml(dayLabel(noteDay)) + '</div>'; day = noteDay; }
            out += str(item.html);
            prev = null;
            continue;
          }
          if (!item || !(item.kind === 'turn' || (item.kind === 'member' && item.message && typeof item.message === 'object'))) continue;
          const s = shape(item, bodyOf, toolsRunningOf);
          const dayKey = row.dayKey(s.message.created_at);
          if (dayKey && dayKey !== day) { out += '<div class="team-day" role="separator">' + escapeHtml(dayLabel(dayKey)) + '</div>'; day = dayKey; prev = null; }
          // Jenny's row always starts a run; so does a prompt row after a teammate message (its "asked Jenny" tag stands by
          // the name) and a teammate message after a prompt.
          const first = s.turn || s.asked !== prevAsked || !row.sameRun(prev, s.message);
          const separateLead = splitSlots && s.turn;
          const speech = separateLead ? { leadIn: s.leadIn, finalText: s.finalText, leadInHtml: leadBody(s.key, s.leadIn, s.live), leadInCount: leadCountOf(s.leadIn), live: s.live } : null;
          const beforeHtml = splitSlots ? (typeof beforeOf === 'function' ? String(beforeOf(item, speech) || '') : '') : '';
          const afterHtml = splitSlots ? (typeof afterOf === 'function' ? String(afterOf(item, speech) || '') : '') : (typeof leadOf === 'function' ? String(leadOf(item) || '') : '');
          const mark = s.team ? marks(s.raw) : null;
          const foot = (typeof footOf === 'function' ? String(footOf(item) || '') : '') + (mark ? mark.note || '' : '');
          const who = author(s.message.author);
          const role = s.turn ? '' : roleOf(s.message.author.member_id);
          // Row 223 Phase 7 (C12): a teammate message's links, under its text (the chips' markup carries their names, so it keys the row).
          const links = s.team && refChips && !s.message.deleted ? String(refChips.rowHtml(s.raw) || '') : '';
          // Row 223 L74.2: a sent ask's files, under its text (the markup carries their ids, so it keys the row; the bytes never enter it).
          const sent = !s.turn && files && !s.message.deleted ? String(files.html('msg:' + s.id, s.raw.attachments) || '') : '';
          const histOpen = Boolean(s.team && !s.message.deleted && s.message.edited_at && versionsOpen(s.id));
          const editsSig = histOpen && Array.isArray(s.raw && s.raw.edits) ? s.raw.edits.map((e) => (e ? e.edited_at : '')).join(',') : '';
          const streamKey = s.turn && s.live && s.finalText && typeof streamKeyOf === 'function' ? str(streamKeyOf(item)) : '';
          const key = [first, who.name, who.former ? 1 : 0, who.avatarKey || '', role, s.message.created_at, timeText(s.message.created_at), streamKey ? '' : s.message.text + row.ticketKey(s.message.text), s.leadIn || '', streamKey ? '' : (s.finalText || ''), s.copyId, beforeHtml, afterHtml, foot, s.mentions.join(','),
            s.message.edited_at || '', s.edited || '', histOpen ? 1 : 0, editsSig, s.message.deleted ? s.message.deleted.by : '', mark ? mark.sig + '|' + (mark.smiley || '') : '', online(),
            s.message.reply_count, s.message.last_reply_at || '', s.thread ? s.thread.reply : '', links, sent, streamKey].join(SEP);
          const hit = cache.get(s.key);
          if (hit && hit.key === key) out += hit.html;
          else {
            const rendered = streamKey ? { html: '', rev: 0 } : body(s.key, s.message.text, s.live, s.mentions, s.leadIn, s.finalText, separateLead);
            const bodyKeep = streamKey ? 'stream:' + streamKey : (rendered.rev ? s.key + ':' + rendered.rev + (s.edited ? ':p:' + s.edited : '') + (s.message.edited_at ? ':e:' + s.message.edited_at + ':' + (online() ? 1 : 0) + ':' + (histOpen ? 1 : 0) : '') : '');
            const hist = histHtml(s, histOpen);
            const parts = { message: s.message, first, before: beforeHtml, after: afterHtml + hist, body: rendered.html, bodyKeep, foot, acts: actsHtml(s, mark), author: tags(s, who, role),
              ...(s.edited ? { body: editedMark(rendered.html, s.edited) } : {}),
              ...(links || sent ? { files: sent + links } : {}), ...(mark ? { chips: mark.chips, pin: mark.pin } : {}) };
            const rawInner = row.rowInnerHtml(parts, ctx);
            const inner = s.message.edited_at ? withEditedExpanded(rawInner, histOpen) : rawInner;
            const html = '<div class="team-msg" data-first="' + first + '" ' + s.attr + '="' + escapeHtml(s.id) + '"' + (s.team ? ' data-team-message="true"' : '') + (s.asked ? ' data-asked-jenny="true"' + (s.raw.board_id ? ' data-message-mark="board"' : '') : '') + ' tabindex="-1">' + inner + '</div>';
            cache.set(s.key, { key, html });
            out += html;
          }
          prev = s.message;
          prevAsked = s.asked;
        }
        return out;
      },
      // Only the rows with these ids (message ids and turn ids) keep their markup.
      keep(ids) {
        const kept = new Set(Array.isArray(ids) ? ids : []);
        for (const key of [...cache.keys()]) if (!kept.has(key.slice(2))) { cache.delete(key); bodies.delete(key); leadBodies.delete(key); }
      },
      size: () => cache.size,
      clear() { cache.clear(); bodies.clear(); leadBodies.clear(); },
      // The roving tab stop over the rows in `scroll`: after each write of the log, the one row that holds it again.
      rove(scroll) {
        const list = Array.from(scroll.querySelectorAll('.team-msg'));
        const stop = list.find((el) => rowKey(el) === active) || list[list.length - 1];
        for (const el of list) if (el.tabIndex !== (el === stop ? 0 : -1)) el.tabIndex = el === stop ? 0 : -1;
      },
      // A row (or a control in it) took the focus: it holds the tab stop now.
      note(event, scroll) {
        const el = event.target && event.target.closest ? event.target.closest('.team-msg') : null;
        if (!el || !scroll.contains(el)) return;
        active = rowKey(el);
        this.rove(scroll);
      },
      // Arrow keys, Home and End on a focused row (the #team timeline's own move).
      key(event, scroll) {
        row.moveRowFocus(event, scroll);
        const now = scroll.ownerDocument.activeElement;
        if (now && now.classList && now.classList.contains('team-msg') && scroll.contains(now)) active = rowKey(now);
      },
    };
  }

  return { createRows };
});
