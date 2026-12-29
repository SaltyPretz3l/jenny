/* The team chat timeline (row 123, slices 2a-5a to 2a-6a). One instance per
 * shown channel, inside the timeline region the Team tab creates once for that
 * channel. It patches by key and never rebuilds: a message row is updated in
 * place only when its revision, run, author name or foot changes, and its
 * Markdown is rendered once per (message id, text and edit time). Existing rows are never
 * moved, so a push keeps the reader's scroll position, text selection and
 * focus.
 *
 * - At the bottom it follows new messages, also through a change of size;
 *   scrolled up it holds its place and offers "Jump to latest" or "{n} new"
 *   (renderer-team-log-view.js, which also draws the placeholders of a first
 *   page on its way and says each arrival once; the log is no live region).
 *   Reaching the top loads an older page and keeps the first visible row where
 *   it was.
 * - At most 400 message rows: at the bottom the oldest are dropped; loading
 *   older pages, or new messages while scrolled up, past 400 drops the
 *   newest, and "Jump to latest" reads them. Disposing stops the store holding
 *   the channel.
 * - A window without the newest (a jump, or the newest dropped) shows "Jump
 *   to latest" the whole time; reaching the bottom loads the next newer page
 *   (the reader keeps their place), and a page that adds no row (thread
 *   replies only) is followed by the next while the log stays at the bottom,
 *   until the newest; meanwhile nothing is marked read and pushed messages
 *   are not drawn.
 * - Opening a channel with unread messages lands on the "New" line (the first unread, at the top of the log) instead of the
 *   bottom, once the log is laid out, and nothing is marked read before that: the reader reaches the end by reading on.
 * - Read state: `chatMarkRead` with the last message shown, only while the
 *   log is laid out (shown on screen), the window has focus, the bottom is
 *   reached and the newest are held. The mark is the channel's `last_seq`
 *   when that is higher: a reply in a followed thread has a channel seq past
 *   the last timeline row and would stay unread forever. The store paces what
 *   is sent.
 * - `setNote` shows one quiet line at the end (a closed thread the host no
 *   longer has). The action row's Reply in thread and the replies button call
 *   `onReply`.
 * - A failed open or overview is asked again only by its Try again button.
 * - Queued and failed posts of this channel are dimmed rows at the end. A post
 *   is drawn once: a settled one by its message id, and a queued one whose
 *   message arrived before the outbox said so by your own message with the
 *   same text, created no earlier than a minute before it was queued. Its
 *   mentions come from the tokens in its own text, so it reads as it will.
 * - Slice 2b-2: a message's chips and pin mark come with its row parts, "Seen by" only for your own latest live
 *   message, and the Markdown is rendered once per (text, edited_at), not per revision, so a reaction does not
 *   render it again. The header's pinned list (renderer-team-pins.js) and the popovers share one popover host.
 * - Row 223 Phase 3 (renderer-team-channel-jenny.js): a root whose thread has a live Jenny frame says "Jenny is replying..." (a link
 *   that opens it), her reply carries its quiet line, and a milestone record (a system author with a `pulse`) is a centred note
 *   of its own, placed by its seq and counted for the day dividers, never a message row.
 * - Row 173: a channel's change records (made, renamed, topic, archived, brought back) are quiet lines after the message each
 *   followed (renderer-team-channel-menu.js `placeChanges`), drawn once the window shows where they go.
 * - Row 226 (renderer-team-channel-controls.js): the channel's Jenny settings log (a model pick, reading on or off) is quiet lines too, placed
 *   among the messages by their time, after the change lines.
 * - The message actions (renderer-team-message-actions.js) draw the action
 *   row, the edit box and the foot's outbox words; after Mark unread the
 *   channel is not marked read again until it is opened again (unless the
 *   Mark unread call failed). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./renderer-team-message-row'), require('./renderer-team-message-actions'), require('./renderer-team-chat-writes'),
      require('./renderer-team-pop'), require('./renderer-team-pins'), require('./renderer-team-files'), require('./renderer-team-channel-menu'), require('./renderer-team-log-view'));
    return;
  }
  root.rendererTeamTimeline = factory(root.rendererTeamMessageRow, root.rendererTeamMessageActions, root.rendererTeamChatWrites,
    root.rendererTeamPop, root.rendererTeamPins, root.rendererTeamFiles, root.rendererTeamChannelMenu, root.rendererTeamLogView);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (rows, actions, chatWrites, popModule, pinsModule, filesModule, channelMenu, logView) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const escapeHtml = ((typeof globalThis !== 'undefined' && globalThis.stringUtils)
    || (typeof require === 'function' ? require('../../shared/string-utils') : null)).escapeHtml;
  const MAX_ROWS = 400;
  const NEAR_TOP_PX = 80;

  function inv() { return globalThis.inventory || {}; }
  // The @Jenny module (resolved when used: it loads before the rows and after the writes).
  function jenny() { return globalThis.rendererTeamChannelJenny || (typeof require === 'function' ? require('./renderer-team-channel-jenny') : null); }
  // Row 271: which rows arrived live (renderer-team-motion.js, resolved when used).
  function motion() { return globalThis.rendererTeamMotion || (typeof require === 'function' ? require('./renderer-team-motion') : null); }
  // Row 226: the daily brief's quiet lines (renderer-team-channel-brief.js, resolved when used).
  function briefModule() { return globalThis.rendererTeamChannelBrief || (typeof require === 'function' ? require('./renderer-team-channel-brief') : null); }
  // Row 226: the channel's Jenny settings lines (renderer-team-channel-controls.js, resolved when used).
  function controlsModule() { return globalThis.rendererTeamChannelControls || (typeof require === 'function' ? require('./renderer-team-channel-controls') : null); }

  // `ctx()` answers what the tab knows now about this frame's team: { online, me, nameOf(id), author(author), mentionName(id),
  // channelName, soleOwner, chatLoaded, canWrite, isOwner }. `writes` is the shown channel's writes.
  let helpSeq = 0;
  function createTimeline({ root, chat, teamId, channelId, ctx, writes, focusComposer = null, onReply = null, onAfterPatch = null }) {
    const doc = root.ownerDocument;
    const win = doc.defaultView;
    helpSeq += 1;
    // Audit M3: the keys of a log, said once for the log (not on every message); DMs have no Copy link (L).
    const helpText = (c) => (c && c.direct
      ? jt('team.dm.logKeys', 'Arrow keys move between messages. R replies, Shift+F10 opens more actions.')
      : jt('team.chat.logKeys', 'Arrow keys move between messages. R replies, L copies a link, Shift+F10 opens more actions.'));
    const jumpWords = jt('team.chat.jump', 'Jump to latest');
    root.innerHTML = '<div class="team-scroll" role="log" aria-live="off" tabindex="-1"></div>'
      + '<p class="sr-only" data-team-log-help>' + escapeHtml(helpText(ctx())) + '</p>'
      + '<p class="sr-only" aria-live="polite" data-team-log-announce></p>'
      + inv().actionButton({ size: 'sm', ariaLabel: jumpWords, title: jumpWords, className: 'team-jump', dataset: { 'team-timeline': 'jump' }, trustedHtml: logView.jumpHtml() });
    const scroll = root.querySelector('.team-scroll');
    const help = root.querySelector('[data-team-log-help]');
    help.id = 'teamLogHelp' + helpSeq;
    scroll.setAttribute('aria-describedby', help.id);
    const jump = root.querySelector('.team-jump');
    jump.hidden = true;
    const view = logView.createLogView({ scroller: scroll, button: jump, label: jumpWords, content: () => Array.from(scroll.children), always: () => line().hasNewer,
      first: () => { if (!landOnNew) return false; landOnNewLine(); view.note(); markRead(); return true; } });
    const loading = logView.createLoading({ log: scroll, host: root });
    const say = logView.createSay(root.querySelector('[data-team-log-announce]'), (id) => ctx().mentionName(id));
    let heardSeq = null; // the newest seq already held: only a later one is an arrival
    const nodes = new Map();
    const arrivals = motion().createArrivals();
    let shownItems = []; // the last pass's rows
    const bodies = new Map(); // message id or 'out:' + entry id -> { rev, names, html }; one per row shown
    let opened = false;
    let newAfter = null;
    let newOwn = false; // Mark unread: the line may sit before your own message
    let landOnNew = false; // the first open with unread: the log still has to land on the New line
    let drawn = 0; // message rows after the last pass (the store has merged a push before it tells)
    let disposed = false;
    let readHeld = false; // Mark unread: no read mark until the channel is opened again
    let note = '';
    // Slice 2b-2: one popover in the channel's main area for the picker, the versions, "Seen by" and the pinned list.
    const main = root.closest('.team-main') || root;
    const pop = popModule.createPop({ host: main });
    const acts = actions.createActions({ root, chat, teamId, channelId, ctx, writes, focusComposer, onReply, pop,
      redraw: () => update({ type: 'acts' }), holdRead: (on, from) => { const was = readHeld; readHeld = on; if (on && Number.isSafeInteger(from)) { newAfter = from; newOwn = true; } return was; } });
    const pins = pinsModule.createPins({ main, chat, teamId, channelId, ctx, call: writes.call, pop });
    // Slice 2c: a message's pictures and files; a fetched picture or a download's state redraws only its row.
    const files = filesModule.createFiles({ teamId, channelId, scroll, ctx, onChange: () => update({ type: 'files' }) });

    const line = () => chat.timeline(teamId, channelId);
    const sendAgain = jenny().createChannelAgain({ chat, teamId, channelId, ctx, call: writes.call, messageById: (id) => line().list.find((m) => m.id === id), redraw: () => update({ type: 'acts' }) });
    // A log that is not laid out (the list screen under 720 px) measures 0 and is never "at the bottom".
    const laidOut = () => scroll.clientHeight > 0;
    const atBottom = view.atBottom;
    const toBottom = () => { scroll.scrollTop = scroll.scrollHeight; };
    const focused = () => !doc.hidden && (typeof doc.hasFocus === 'function' ? doc.hasFocus() : true);

    // `names`: the mentions as resolved now, so a member who joins the list redraws the body.
    function body(key, rev, names, text, mentions) {
      const held = bodies.get(key);
      if (held && held.rev === rev && held.names === names) return held.html;
      const html = rows.bodyHtml(text, mentions, ctx(), doc);
      bodies.set(key, { rev, names, html });
      return html;
    }

    // The posts to draw at the end: not one whose message is shown (by id once settled; before that, a
    // queued post claims one own message with its text, not one settled here and not older than it).
    function pendingEntries(all, list, me) {
      const posts = all.filter((e) => rows.isOpenPost(e) && e.channel_id === channelId && !e.thread_root_id);
      return rows.pendingPosts(posts, list, me, (id) => chat.settledId(teamId, id));
    }

    // The rows the page should hold, in order: { key, kind, sig, html, attrs }.
    function wanted() {
      const c = ctx();
      if (!chat.team(teamId)) return [];
      const current = line();
      const items = [];
      const team = chat.team(teamId);
      const failure = (!team.loaded && team.error) || current.error; // the overview's, else the channel's
      if (failure) {
        items.push({ key: 'error', kind: 'error', sig: 'e' + String(failure.code) + failure.reason, html: '<p>'
          + escapeHtml(jt('team.chat.loadFailed', 'Messages could not be loaded. {reason}', { reason: rows.words.errorText(failure) })) + '</p>'
          + inv().actionButton({ label: jt('team.chat.tryAgain', 'Try again'), size: 'sm', dataset: { 'team-tab-action': 'retry-history' } }) });
      }
      const record = chat.channel(teamId, channelId);
      const floor = Math.max(current.floorSeq || 0, (record && record.floor_seq) || 0);
      if (current.loaded && !current.hasMore && floor > 1 && (!current.list.length || current.list[0].seq >= floor)) {
        items.push({ key: 'pruned', kind: 'pruned', sig: 'p', html: escapeHtml(jt('team.chat.pruned', 'Older messages were removed by the team’s history limit.')) });
      }
      const all = chat.pending(teamId);
      const pending = pendingEntries(all, current.list, c.me);
      const related = rows.relatedEntries(all, channelId);
      // A channel's change records, placed among the messages held; none until the window is loaded.
      const placed = channelMenu.placeChanges(current.loaded && record ? record.changes : [], current.list, { hasMore: current.hasMore, hasNewer: current.hasNewer });
      // Row 226: the quiet lines of the channel's Jenny settings (a model pick, reading on or off), placed by their time among the same.
      const settings = record && current.loaded && controlsModule() ? controlsModule().timelineNotes({ row: record, list: current.list, nameOf: c.nameOf, timeText: rows.timeText, channelName: c.channelName,
        hasMore: current.hasMore, hasNewer: current.hasNewer }) : null;
      if (settings) {
        placed.lead.push(...settings.lead);
        for (const [seq, extra] of settings.after) placed.after.set(seq, (placed.after.get(seq) || []).concat(extra));
      }
      const lines = (list) => list.map((change, i) => change.item || ({ key: 'chg:' + change.kind + ':' + change.at + ':' + change.seq_after + ':' + i, kind: 'chan', html: channelMenu.changeHtml(change, c, record.changes) }))
        .filter((item) => item.html).map((item) => ({ ...item, sig: item.html }));
      if (current.loaded && !current.list.length && !pending.length) {
        const invite = c.soleOwner && !c.direct ? inv().actionButton({ label: jt('settings.team.invite.heading', 'Invite someone'), variant: 'primary', size: 'sm', dataset: { 'team-tab-action': 'invite' } }) : '';
        items.push({ key: 'empty', kind: 'empty', sig: 'y' + (invite ? 1 : 0) + c.channelTitle, html: '<b>' + escapeHtml(c.channelTitle) + '</b>'
          + escapeHtml(c.direct ? jt('team.dm.empty', 'No messages yet.') : jt('team.chat.empty', 'Everyone on the team can read and post here.')) + invite });
        items.push(...lines(placed.lead));
      }
      let prev = null;
      let day = '';
      let freshPlaced = false;
      // "Seen by" goes under your own latest live message only.
      const seenId = (current.list.slice().reverse().find((m) => rows.isOwnMessage(m, c.me) && !m.deleted) || {}).id;
      // E59: each followed thread's unseen replies, from the channel row (a root's link shows "N new").
      const threadNew = chat.threadCounts(teamId, channelId);
      for (const message of current.list) {
        const key = rows.dayKey(message.created_at);
        if (key && key !== day) { items.push({ key: 'day:' + key, kind: 'day', sig: rows.dayLabel(key), html: escapeHtml(rows.dayLabel(key)) }); day = key; prev = null; }
        if (message === current.list[0] && placed.lead.length) { items.push(...lines(placed.lead)); prev = null; }
        const pulse = jenny().pulseItem(message, c, rows) || (briefModule() ? briefModule().noteItem(message, c, rows) : null); // a milestone or a daily brief's quiet line: a note, never a message row, never the New line
        if (pulse) {
          items.push(pulse);
          prev = null;
          if (placed.after.get(message.seq)) items.push(...lines(placed.after.get(message.seq)));
          continue;
        }
        if (newAfter !== null && !freshPlaced && message.seq > newAfter && (newOwn || !rows.isOwnMessage(message, c.me))) {
          items.push({ key: 'new', kind: 'new', sig: 'n', html: escapeHtml(jt('team.chat.new', 'New')) });
          freshPlaced = true;
          prev = null;
        }
        const first = !rows.sameRun(prev, message);
        const author = c.author(message.author);
        const deletedBy = message.deleted ? c.nameOf(message.deleted.by) : '';
        const names = rows.mentionKey(message.mentions, c, message.text);
        const html = message.deleted ? '' : body(message.id, rows.bodyKey(message), names, rows.spokenText(message), message.mentions);
        const part = acts.parts(message, related.get(message.id) || [], c, { seen: message.id === seenId });
        const fresh = threadNew.get(message.id) || 0;
        const frame = jenny().heldFrame(chat, teamId, channelId, message.id);
        const jennyAfter = jenny().afterFor(message, c, { frame, again: sendAgain.html(message, c, frame) });
        const block = files.row(message, c); // built again only when its signature changed
        items.push({ key: 'msg:' + message.id, kind: 'msg', message, first, body: html, files: block.html, pending: '', edit: part.edit, chips: part.chips, pin: part.pin, facts: part.facts, foot: part.foot, acts: part.acts, fresh, after: (part.after || '') + (jennyAfter.html || ''), versionsOpen: part.versionsOpen,
          sig: part.sig === 'edit' ? 'edit' : [message.rev, first, author.name, author.former, author.avatarKey || '', deletedBy, message.edited_at, message.reply_count, message.last_reply_at, fresh, names, part.sig, block.sig, jennyAfter.sig].join('|') });
        prev = message;
        const after = placed.after.get(message.seq);
        if (after) { items.push(...lines(after)); prev = null; }
      }
      if (note) items.push({ key: 'note', kind: 'note', sig: note, html: escapeHtml(note) });
      for (const entry of pending) {
        const message = { id: entry.entry_id, author: { kind: 'member', member_id: c.me }, created_at: entry.created_at, text: entry.text, edited_at: null, deleted: null, reply_count: 0, ...(Array.isArray(entry.refs) && entry.refs.length ? { refs: entry.refs } : {}) }; // a waiting post shows its links too
        const part = acts.pendingParts(entry, c);
        const mentions = chatWrites.tokenIds(entry.text);
        const names = rows.mentionKey(mentions, c, entry.text);
        const pendingAuthor = c.author(message.author);
        items.push({ key: 'out:' + entry.entry_id, kind: 'msg', message, first: true, pending: entry.state, foot: part.foot,
          body: body('out:' + entry.entry_id, entry.text, names, entry.text, mentions), sig: [part.sig, pendingAuthor.name, pendingAuthor.avatarKey || '', names].join('|') });
      }
      return items;
    }

    function fill(el, item) {
      el.dataset.sig = item.sig;
      if (item.kind !== 'msg') {
        const classes = { day: 'team-day', new: 'team-new', pruned: 'team-pruned', empty: 'team-empty', error: 'team-timeline-error', note: 'team-thread-gone', chan: 'team-chan-event', pulse: 'team-pulse' };
        el.className = classes[item.kind];
        if (item.kind === 'day' || item.kind === 'new') el.setAttribute('role', 'separator');
        else if (item.role) el.setAttribute('role', item.role);
        el.innerHTML = item.html;
        rows.hydrateRichBlocks(el);
        return;
      }
      el.className = 'team-msg';
      el.tabIndex = el.tabIndex === 0 ? 0 : -1;
      el.dataset.first = String(item.first);
      if (item.pending) { el.dataset.pending = 'true'; el.removeAttribute('data-message-id'); delete el.dataset.seq; } else {
        el.dataset.messageId = item.message.id;
        el.dataset.seq = String(item.message.seq);
        el.removeAttribute('data-pending');
      }
      el.innerHTML = rows.rowInnerHtml(item, ctx());
      const editedBtn = el.querySelector('.team-msg__edited');
      if (editedBtn) { editedBtn.removeAttribute('aria-haspopup'); editedBtn.setAttribute('aria-expanded', String(Boolean(item.versionsOpen))); }
      rows.hydrateRichBlocks(el);
    }

    // Brings the page to `items` (renderer-team-message-row.js `patchRows`).
    // Every pass: the log's name follows the channel's title (a name resolved later, a rename).
    function patch() {
      const c = ctx();
      const label = jt('team.chat.logLabel', 'Messages in {channel}', { channel: c.channelTitle });
      if (scroll.getAttribute('aria-label') !== label) scroll.setAttribute('aria-label', label);
      const helpWords = helpText(c);
      if (help.textContent !== helpWords) help.textContent = helpWords;
      const items = wanted();
      rows.patchRows(scroll, nodes, items, fill, (key) => bodies.delete(key.startsWith('msg:') ? key.slice(4) : key));
      shownItems = items;
      return items;
    }

    // Row 271: marks what arrived, after the scroll is set so that no measure sees a moving row.
    function arrive(pinned, change) {
      const me = ctx().me;
      const list = shownItems.filter((item) => item.kind === 'msg').map((item) => ({ key: item.key, el: nodes.get(item.key), own: rows.isOwnMessage(item.message, me), as: rows.isOwnMessage(item.message, me) ? 'own' : '', temp: Boolean(item.pending) }));
      motion().paint(arrivals, teamId + '|' + channelId, list, { ready: Boolean(line().loaded), quiet: Array.isArray(change.newer) || line().hasNewer, pinned });
    }

    function lastSeq() {
      const list = line().list;
      return list.length ? list[list.length - 1].seq : 0;
    }

    function markRead() {
      if (disposed || readHeld || landOnNew || !line().loaded || line().hasNewer || !focused() || !laidOut() || !atBottom()) return;
      const record = chat.channel(teamId, channelId);
      const seq = Math.max(lastSeq(), (record && record.last_seq) || 0);
      if (seq) void chat.markRead(teamId, channelId, seq);
    }

    function messageCount() { return line().list.length; }

    // A first page on its way: placeholders, unless something is already held or the read failed.
    function waiting() {
      const team = chat.team(teamId);
      const current = line();
      return Boolean(ctx().online && !current.loaded && !current.error && !current.list.length && !(team && !team.loaded && team.error)
        && !chat.pending(teamId).some((e) => e.channel_id === channelId && !e.thread_root_id));
    }

    // Says what a push brought, once: never your own, a first load, a page or a redraw.
    function announce(change) {
      const me = ctx().me;
      const held = line();
      if (!held.loaded) { heardSeq = null; return; }
      const top = lastSeq();
      if (heardSeq !== null && change.type === 'messages' && !change.reset && change.channel_id === channelId) {
        say(held.list.filter((m) => m.seq > heardSeq && !m.deleted && !rows.isOwnMessage(m, me)).map((m) => ({ who: ctx().author(m.author).name, text: m.text })));
      }
      heardSeq = Math.max(heardSeq === null ? 0 : heardSeq, top);
    }

    // A full redraw pass after a store change. `older` and `newer` keep the reader's place; at the bottom it follows
    // while the newest are held.
    function update(change = {}) {
      if (disposed) return;
      if (change.type === 'cleared') { opened = false; newAfter = null; newOwn = false; landOnNew = false; heardSeq = null; view.pin(); bodies.clear(); }
      if (change.type === 'timeline' && change.reset && newAfter === null && line().loaded) {
        const record = chat.channel(teamId, channelId);
        if (record && record.unread > 0 && record.last_read_seq < record.last_seq) { newAfter = record.last_read_seq; landOnNew = true; }
      }
      const newer = Array.isArray(change.newer);
      const stick = !newer && !line().hasNewer && ((laidOut() && (atBottom() || view.stayed())) || (change.type === 'timeline' && change.reset));
      const height = scroll.scrollHeight;
      const top = scroll.scrollTop;
      patch();
      if (Array.isArray(change.older) && change.older.length) {
        scroll.scrollTop = top + (scroll.scrollHeight - height);
        if (chat.trim(teamId, channelId, 'newest', MAX_ROWS)) patch();
      } else if (newer) {
        // Past the cap the oldest go; the rows the reader sees stay where they were.
        const [h2, t2] = [scroll.scrollHeight, scroll.scrollTop];
        if (chat.trim(teamId, channelId, 'oldest', MAX_ROWS)) { patch(); scroll.scrollTop = t2 - (h2 - scroll.scrollHeight); }
        if (!change.newer.length && line().hasNewer && !line().error && laidOut() && atBottom()) void chat.loadNewer(teamId, channelId);
      } else if (stick) {
        if (chat.trim(teamId, channelId, 'oldest', MAX_ROWS)) patch();
        view.pin();
        toBottom();
      } else {
        // Scrolled up: the place holds; past the cap the newest go (Jump to latest reads them again).
        const more = change.type === 'messages' ? messageCount() - drawn : 0;
        view.note();
        view.arrived(more);
        if (chat.trim(teamId, channelId, 'newest', MAX_ROWS)) patch();
      }
      drawn = messageCount();
      if (landOnNew) landOnNewLine();
      arrive(stick, change);
      announce(change);
      loading.set(waiting());
      view.note();
      openIfReady();
      markRead();
      files.scan();
      if (onAfterPatch) onAfterPatch();
    }

    // The first unread message at the top of the log, once the log is laid out; with no New line drawn (every unread message is
    // yours) the log stays where it is.
    function landOnNewLine() {
      const mark = nodes.get('new');
      if (!mark) { landOnNew = false; return; }
      if (!laidOut()) return;
      landOnNew = false;
      scroll.scrollTop = Math.max(0, mark.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop);
      view.clear();
    }

    // The channel is opened once the team's chat is in and the team is connected. After a failure it
    // stays "opened": only Try again asks again.
    function openIfReady() {
      const c = ctx();
      if (opened || !c.online || !c.chatLoaded) return;
      opened = true;
      // After this pass: the store tells its readers at once that the channel is loading.
      void Promise.resolve().then(() => (disposed ? null : chat.openChannel(teamId, channelId)));
    }

    function onScroll() {
      if (disposed) return;
      // Not while a failure is shown: its Try again asks.
      if (scroll.scrollTop < NEAR_TOP_PX && line().hasMore && !line().older && !line().error) void chat.loadOlder(teamId, channelId);
      view.scrolled();
      if (laidOut() && atBottom()) {
        if (line().hasNewer) { if (!line().error) void chat.loadNewer(teamId, channelId); } else if (chat.trim(teamId, channelId, 'oldest', MAX_ROWS)) { patch(); toBottom(); }
        markRead();
      }
    }

    function onClick(event) {
      if (jenny().pulseClick(event, ctx()) || sendAgain.press(event)) return; // a milestone's chat link, or Send again
      const target = event.target && event.target.closest ? event.target.closest('[data-team-timeline], [data-team-tab-action="retry-history"]') : null;
      if (!target) return;
      if (target.dataset.teamTabAction === 'retry-history') {
        const team = chat.team(teamId);
        if (team && !team.loaded && team.error) chat.retryOverview(teamId);
        else void chat.openChannel(teamId, channelId);
        return;
      }
      if (line().hasNewer) { void chat.openChannel(teamId, channelId); return; }
      if (view.jump()) markRead(); // a smooth jump marks read when it arrives (onScroll)
    }

    // Arrow keys move between messages (one tab stop, a roving index).
    const onKeydown = (event) => rows.moveRowFocus(event, scroll);

    const onFocus = () => markRead();
    scroll.addEventListener('scroll', onScroll);
    root.addEventListener('click', onClick);
    scroll.addEventListener('keydown', onKeydown);
    if (win) win.addEventListener('focus', onFocus);
    update({ type: 'start' });

    return {
      update,
      logRoot: scroll,
      // The element F6 lands on: the message with the tab stop, else the log.
      focusTarget: () => scroll.querySelector('.team-msg[tabindex="0"]') || scroll,
      editLast: () => acts.editLast(),
      backToEdit: () => acts.backToEdit(),
      setNote(text) { note = String(text || ''); update({ type: 'note' }); },
      dispose() {
        disposed = true;
        view.dispose();
        loading.dispose();
        files.dispose();
        pins.dispose();
        acts.dispose();
        pop.dispose();
        scroll.removeEventListener('scroll', onScroll);
        root.removeEventListener('click', onClick);
        scroll.removeEventListener('keydown', onKeydown);
        if (win) win.removeEventListener('focus', onFocus);
        chat.closeChannel(teamId, channelId);
        nodes.clear();
        bodies.clear();
      },
    };
  }

  return { createTimeline, MAX_ROWS };
});
