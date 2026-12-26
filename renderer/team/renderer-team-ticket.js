/* One project ticket (row 272, slice S2): the title, the fields (State, Who has it, Label, Due, Follow), the text, Work on
 * this and Edit, "Work so far", and "Comments and changes" with the comment box. Drawn in a container the Tickets view or
 * My tickets gives it; what it shows comes from that project's holder (renderer-team-tickets-data.js).
 *
 * Each field sends one `ticketUpdate` with the revision held and is disabled while it runs; a conflict reads the ticket
 * again and says so. The frame and the comment box are built once, so what is typed survives a redraw and a refusal; the
 * draft is kept per ticket by the caller. Host text is untrusted: escaped, comments through the channel's Markdown path. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('./renderer-team-tickets-data'), require('./renderer-team-message-row'), require('./renderer-team-avatars'), require('./renderer-team-ticket-suggest'), require('./renderer-team-ticket-links'));
    return;
  }
  root.rendererTeamTicket = factory(root.stringUtils, root.rendererTeamTicketsData, root.rendererTeamMessageRow, root.rendererTeamAvatars, root.rendererTeamTicketSuggest, root.rendererTeamTicketLinks);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (strings, data, rows, avatars, suggest, links) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { escapeHtml } = strings;
  const { conflictWords, dateText, link, paint, skeleton, stateWord } = data;
  const tag = () => globalThis.jennyI18n?.tag?.() || undefined;
  const inv = () => globalThis.inventory || {};
  const dateField = () => globalThis.inventoryDateField || (typeof require === 'function' ? require('../inventory/date-field') : null);
  const NEW_LABEL = '__new';
  const button = (act, label, options = {}) => inv().actionButton({ label, size: 'sm', variant: options.variant || 'ghost', title: options.title, disabled: options.disabled,
    dataset: { 'tk-act': act, ...(options.dataset || {}) }, ...(options.more || {}) });

  function whenText(iso, ctx) {
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) return '';
    const now = new Date();
    const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Math.round((day(now) - day(at)) / 86400000);
    const time = ctx.timeText(at.getTime());
    if (days === 0) return time;
    if (days === 1) return jt('team.tickets.yesterday', 'Yesterday {time}', { time });
    if (days > 1 && days < 7) return at.toLocaleDateString(tag(), { weekday: 'long' }) + ' ' + time;
    return at.toLocaleDateString(tag(), { day: 'numeric', month: 'short', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
  }

  // One quiet line for a change; a kind this build does not know still says that something changed.
  function eventText(entry, ctx) {
    const name = entry.by ? ctx.nameOf(entry.by) : 'Jenny';
    const p = { name };
    if (entry.kind === 'created') return jt('team.tickets.event.created', '{name} made this', p);
    if (entry.kind === 'state' && stateWord(entry.to)) {
      return entry.suggested ? jt('team.tickets.event.suggested', 'Jenny suggested it and {name} moved it to {state}', { name, state: stateWord(entry.to) })
        : jt('team.tickets.event.moved', '{name} moved it to {state}', { name, state: stateWord(entry.to) });
    }
    if (entry.kind === 'assignee') {
      if (!entry.to) return jt('team.tickets.event.unassigned', '{name} took it off its owner', p);
      if (entry.to === entry.by) return jt('team.tickets.event.took', '{name} took it', p);
      if (entry.to === ctx.team.member_id) return jt('team.tickets.event.gaveYou', '{name} gave it to you', p);
      return jt('team.tickets.event.gave', '{name} gave it to {other}', { name, other: ctx.nameOf(entry.to) });
    }
    if (entry.kind === 'label') return entry.to ? jt('team.tickets.event.label', '{name} labelled it {label}', { name, label: entry.to }) : jt('team.tickets.event.noLabel', '{name} removed the label', p);
    if (entry.kind === 'due') {
      return entry.to ? jt('team.tickets.event.due', '{name} set the due date to {date}', { name, date: dateText(entry.to) })
        : jt('team.tickets.event.noDue', '{name} removed the due date', p);
    }
    if (entry.kind === 'title') return jt('team.tickets.event.title', '{name} changed the title', p);
    if (entry.kind === 'text') return jt('team.tickets.event.text', '{name} changed the description', p);
    if (entry.kind === 'chat') return jt('team.tickets.event.chat', '{name} started a chat from it', p);
    if (entry.kind === 'deleted') return jt('team.tickets.event.deleted', '{name} deleted this ticket', p);
    if (entry.kind === 'restored') return jt('team.tickets.event.restored', '{name} brought it back', p);
    return jt('team.tickets.event.unknown', '{name} changed this ticket', p);
  }

  function createTicketPane({ root, holder, number, store, ctx, form, drafts, backLabel, onBack, onDeleted = () => {}, onSeen = () => {} }) {
    const teamId = holder.teamId;
    const projectId = holder.projectId;
    const s = { disposed: false, busy: false, note: '', editing: 0, editText: '', confirming: 0, shown: true, seenRev: 0, last: {}, frame: '', bodies: new Map() }; // bodies: a comment's seq -> { text, html }
    const on = () => ctx().team.state === 'online';
    const project = () => store.project(teamId, projectId) || {};
    const writes = () => data.canWrite(project().role, ctx().team.role);
    const ticket = () => holder.ticket(number);
    const part = (name) => root.querySelector('[data-tp="' + name + '"]');
    const field = () => root.querySelector('[data-tk-comment-field]');
    const intent = (request) => globalThis.rendererTeamNotify?.request({ teamId, projectId, ...request });
    const barredWhy = () => (!on() ? data.offlineWhy() : writes() ? '' : data.readerWhy());
    const commentWhy = () => (!on() ? data.offlineWhy() : ctx().team.role === 'read_only' ? jt('team.tickets.readOnlyComment', 'Read-only members cannot comment.') : '');

    function write(name, html) {
      const el = part(name);
      if (!el || s.last[name] === html) return false;
      paint(el, html);
      s.last[name] = html;
      return true;
    }
    function frameFor(kind, html) {
      if (s.frame === kind) return false;
      paint(root, html);
      s.frame = kind;
      s.last = {};
      return true;
    }
    const backButton = () => button('back', '‹ ' + backLabel, { title: jt('team.tickets.back', 'Back to {place}', { place: backLabel }) });
    const backHtml = () => '<div class="tk-back">' + backButton() + '</div>';

    function buildTicket() {
      if (!frameFor('ticket', '<div class="tk-ticket"><div class="tk-back" data-tp="back"></div><h2 class="tk-title" data-tp="title" dir="auto"></h2><aside class="tk-facts" data-tp="facts"></aside>'
        + '<div class="tk-ticket__main"><div data-tp="tray"></div><p class="team-set-note" role="status" data-tp="note"></p><div data-tp="body"></div>'
        + '<section class="tk-main-sec" data-tk-work><h3></h3><div data-tp="work"></div></section>'
        + '<section class="tk-main-sec tk-activity" data-tk-activity><h3></h3><div data-tp="activity"></div>'
        + '<div class="team-composer"><textarea class="team-composer__input" data-tk-comment-field rows="1" dir="auto"></textarea><div class="team-composer__bar">'
        + '<span class="team-composer__left-group" data-tp="commentwhy"></span><div class="team-composer__right-group" data-tp="send"></div></div></div></section></div></div>')) return;
      root.querySelector('.tk-facts').setAttribute('aria-label', jt('team.tickets.facts', 'About this ticket'));
      root.querySelector('[data-tk-work] > h3').textContent = jt('team.tickets.work', 'Work so far');
      root.querySelector('[data-tk-activity] > h3').textContent = jt('team.tickets.activity', 'Comments and changes');
      const add = jt('team.tickets.addComment', 'Add a comment');
      field().setAttribute('aria-label', add);
      field().setAttribute('placeholder', add);
      field().value = drafts.get(number) || '';
    }

    function factsHtml(t) {
      const c = ctx();
      const barred = Boolean(barredWhy());
      const select = (name, label, value, options) => inv().selectField({ id: 'teamTicket-' + name, label, value, options, disabled: barred, dataset: { 'tk-field': name } });
      const writers = (holder.members() || []).filter((m) => data.canWrite(m.role, '')).map((m) => m.member_id);
      const person = (id) => ({ value: id, label: id === c.team.member_id ? jt('team.tickets.you', '{name} (you)', { name: c.nameOf(id) }) : c.nameOf(id) });
      const who = [{ value: '', label: jt('team.tickets.nobody', 'Nobody') }, ...writers.map(person)];
      if (t.assignee && !writers.includes(t.assignee)) who.push({ value: t.assignee, label: t.holder_left ? data.holderName(t, c) : c.nameOf(t.assignee) });
      const labels = [...new Set([...holder.labels(), ...(t.label ? [t.label] : [])])];
      const why = barredWhy();
      const follow = jt('team.tickets.followTitle', 'Tell me when someone comments or moves it');
      return select('state', jt('team.tickets.stateLabel', 'State'), t.state, data.STATES.map((state) => ({ value: state, label: stateWord(state) })))
        + (why ? '<p class="tk-why">' + escapeHtml(why) + '</p>' : '')
        + select('assignee', jt('team.tickets.who', 'Who has it'), t.assignee || '', who)
        + select('label', jt('team.tickets.label', 'Label'), t.label || '', [{ value: '', label: jt('team.tickets.noLabel', 'None') }, ...labels.map((label) => ({ value: label, label })),
          { value: NEW_LABEL, label: jt('team.tickets.newLabel', 'New label…') }])
        + dateField()({ id: 'teamTicket-due', label: jt('team.tickets.dueLabel', 'Due'), value: t.due || '', disabled: barred, dataset: { 'tk-field': 'due' } })
        + button('follow', t.following ? jt('team.tickets.following', 'Following') : jt('team.tickets.follow', 'Follow'),
          { variant: 'secondary', title: on() ? follow : data.offlineWhy(), disabled: !on(), more: { ariaPressed: Boolean(t.following) } });
    }

    function bodyHtml(t) {
      const why = barredWhy();
      const more = jt('team.tickets.more', 'More for this ticket');
      const copy = jt('team.link.copyLabel', 'Copy link');
      return (t.text ? '<p class="tk-text" dir="auto">' + escapeHtml(t.text) + '</p>' : '') + '<div class="tk-acts">'
        + button('work', jt('team.tickets.workOnThis', 'Work on this'), { variant: t.suggestion ? 'secondary' : 'primary', disabled: Boolean(why), title: why || jt('team.tickets.workTitle', 'Start a Project Chat about this ticket') })
        + button('copy', copy, { variant: 'secondary', title: copy })
        + button('edit', jt('team.tickets.edit', 'Edit'), { disabled: Boolean(why), title: why || jt('team.tickets.editTitle', 'Change the title or the description') })
        + button('menu', '…', { variant: 'secondary', title: more, more: { ariaLabel: more, ariaHaspopup: 'menu' } }) + '</div>';
    }

    function workHtml(t) {
      const c = ctx();
      const row = (act, dataset, name, note) => inv().actionButton({ plain: true, className: 'team-row team-row--link team-home__row', title: name, dataset: { 'tk-act': act, ...dataset },
        trustedHtml: '<span class="team-row__name" dir="auto">' + escapeHtml(name) + '</span><span class="team-row__note">' + escapeHtml(note) + '</span>' });
      const chats = (t.chats || []).map((chat) => (chat.gone ? '<p class="team-page__fact">' + escapeHtml(jt('team.tickets.chatGone', 'A chat that was deleted')) + '</p>'
        : row('open-chat', { session: chat.session_id }, chat.title || jt('team.projects.untitled', 'Untitled conversation'),
          jt('team.tickets.chatNote', 'Chat · {name} · {time}', { name: c.nameOf(chat.by), time: whenText(chat.at, c) }))));
      const files = (t.work || []).map((file) => {
        // A revert names who put it back as its prompter; an approver is only named when the host knows one.
        const name = file.approver_member_id ? c.nameOf(file.approver_member_id) : '';
        const note = file.reverted ? (file.prompter_member_id ? jt('team.tickets.putBack', 'Put back by {name}', { name: c.nameOf(file.prompter_member_id) }) : jt('team.tickets.putBackSomeone', 'Put back'))
          : file.rule ? jt('team.tickets.byRule', 'Changed by Jenny · allowed by a rule')
            : name ? jt('team.tickets.approved', 'Changed by Jenny · approved by {name}', { name }) : jt('team.tickets.changed', 'Changed by Jenny');
        return row('open-file', { path: file.path }, file.path, note);
      });
      return chats.length + files.length ? chats.join('') + files.join('') : '<p class="team-page__fact">' + escapeHtml(jt('team.tickets.noWork', 'No chats yet. Work on this starts one.')) + '</p>';
    }

    // Rendered once per text: the page is written again on every change of the ticket.
    function commentBody({ seq, text }) {
      const held = s.bodies.get(seq);
      if (held && held.text === text) return held.html;
      const html = rows.bodyHtml(text, [], null, root.ownerDocument);
      s.bodies.set(seq, { text, html });
      return html;
    }
    function commentHtml(entry) {
      const c = ctx();
      const name = entry.by ? c.nameOf(entry.by) : 'Jenny';
      const look = c.avatarOf?.(entry.by) || {};
      const mine = entry.by === c.team.member_id && !entry.gone && !commentWhy();
      const seq = { seq: String(entry.seq) };
      let text = entry.gone ? '<em>' + escapeHtml(jt('team.tickets.commentDeleted', 'Comment deleted')) + '</em>' : commentBody(entry);
      let acts = mine ? link('comment-edit', jt('team.tickets.edit', 'Edit'), seq) + link('comment-delete', jt('team.tickets.delete', 'Delete'), seq) : '';
      if (mine && s.editing === entry.seq) {
        text = '<textarea class="team-composer__input" data-tk-edit-field rows="3" dir="auto">' + escapeHtml(entry.text) + '</textarea>';
        acts = link('comment-save', jt('team.tickets.save', 'Save'), seq) + link('comment-cancel', jt('team.tickets.cancel', 'Cancel'), seq);
      } else if (mine && s.confirming === entry.seq) {
        acts = '<span>' + escapeHtml(jt('team.tickets.deleteComment', 'Delete this comment?')) + '</span>' + link('comment-confirm', jt('team.tickets.delete', 'Delete'), seq)
          + link('comment-cancel', jt('team.tickets.keep', 'Keep'), seq);
      }
      return '<div class="team-msg" data-first="true" data-tk-seq="' + escapeHtml(entry.seq) + '">' + avatars.avatarHtml({ name, initial: Array.from(name)[0] || '?', avatarIcon: look.icon, avatarColor: look.color })
        + '<div class="team-msg__body"><div class="team-msg__meta"><span class="team-msg__author">' + escapeHtml(name) + '</span><time class="team-msg__time">' + escapeHtml(whenText(entry.at, c))
        + (entry.edited_at && !entry.gone ? ' · ' + escapeHtml(jt('team.tickets.edited', 'edited')) : '') + '</time></div><div class="team-msg__text chat-bubble-markdown" dir="auto">' + text + '</div>'
        + (acts ? '<div class="tk-comment-acts">' + acts + '</div>' : '') + '</div></div>';
    }

    const sourceWord = (source) => (source.kind === 'message' ? jt('team.tickets.fromMessage', 'from a message') : jt('team.tickets.fromChat', 'from a chat message'));
    function openSource(source) {
      intent(source.kind === 'message' ? { kind: 'open', channelId: source.channel_id, messageId: source.message_id } : { kind: 'conversation', sessionId: source.session_id, messageId: source.message_id });
    }
    function activityHtml(t) {
      const c = ctx();
      const earlier = t.more ? '<p>' + link('earlier', jt('team.tickets.earlier', 'Show earlier')) + '</p>' : '';
      return earlier + (t.activity || []).map((entry) => (entry.kind === 'comment' ? commentHtml(entry)
        : '<p class="tk-event">' + escapeHtml(eventText(entry, c)) + (entry.kind === 'created' && t.source ? ' ' + link('source', sourceWord(t.source)) : '') + ' · ' + escapeHtml(whenText(entry.at, c)) + '</p>')).join('');
    }

    // The control that has the focus, by what survives a rewrite of its part.
    const focusKey = (el) => ({ id: el.id, act: el.dataset.tkAct, field: el.dataset.tkField, seq: el.dataset.seq, edit: el.hasAttribute('data-tk-edit-field') });
    function focusAgain(key) {
      const again = (key.id && root.ownerDocument.getElementById(key.id)) || (key.edit && root.querySelector('[data-tk-edit-field]'))
        || (key.field && root.querySelector('[data-tk-field="' + key.field + '"]'))
        || (key.act && [...root.querySelectorAll('[data-tk-act]')].find((el) => el.dataset.tkAct === key.act && el.dataset.seq === key.seq));
      if (again && !again.disabled) again.focus({ preventScroll: true });
    }
    // A change disables its field and a dialog closes over a rewritten button: both drop the focus to the page.
    function regainFocus() {
      const { activeElement, body } = root.ownerDocument;
      if (s.focused && s.shown && (!activeElement || activeElement === body)) focusAgain(s.focused);
    }

    // The control that had the focus, found again after its part was rewritten.
    function keepFocus(run) {
      const doc = root.ownerDocument;
      const before = doc.activeElement;
      if (!before || !root.contains(before)) { run(); return; }
      const key = focusKey(before);
      run();
      if (!before.isConnected) focusAgain(key);
    }

    function render() {
      if (s.disposed) return;
      const t = ticket();
      if (holder.isGone(number)) {
        frameFor('gone', backHtml() + '<p class="team-page__fact" data-tk-gone>' + escapeHtml(jt('team.tickets.gone', 'This ticket was deleted.')) + '</p>');
        return;
      }
      if (!t || !Array.isArray(t.activity)) {
        const error = holder.errorOf(number);
        frameFor(error ? 'error' : 'loading', backHtml() + (error ? '<p class="team-set-note" role="status">' + escapeHtml(ctx().errorText(error)) + ' ' + link('retry', jt('team.tickets.retry', 'Try again')) + '</p>'
          : skeleton()));
        return;
      }
      keepFocus(() => {
        buildTicket();
        write('back', backButton());
        write('title', escapeHtml(t.title) + ' <span class="tk-num">#' + escapeHtml(t.number) + '</span>');
        write('facts', factsHtml(t));
        write('tray', suggest.trayHtml(t, barredWhy()));
        write('body', bodyHtml(t));
        write('work', workHtml(t));
        const typed = root.querySelector('[data-tk-edit-field]');
        const wrote = write('activity', activityHtml(t));
        const editor = root.querySelector('[data-tk-edit-field]');
        if (wrote && editor && typed) editor.value = s.editText;
      });
      const note = part('note');
      const words = s.note || (on() ? '' : data.offlineWhy());
      if (note.textContent !== words) note.textContent = words;
      note.hidden = !words;
      // A running change disables the fields where they are, so the picked value does not flicker back.
      for (const el of part('facts').querySelectorAll('select, input, button')) el.disabled = s.busy || (el.dataset.tkAct === 'follow' ? !on() : Boolean(barredWhy()));
      const why = commentWhy();
      write('commentwhy', why ? '<span class="tk-why">' + escapeHtml(why) + '</span>' : '');
      write('send', button('comment', jt('team.tickets.comment', 'Comment'), { variant: 'secondary', disabled: Boolean(why), title: why || jt('team.tickets.commentTitle', 'Add your comment') }));
      field().disabled = Boolean(why);
      part('send').querySelector('button').disabled = Boolean(why) || s.busy;
      if (t.news && s.shown && t.rev !== s.seenRev) { // once per change: a refusal is not sent again, later news is
        s.seenRev = t.rev;
        void holder.send('ticketSeen', number).then((answer) => { if (!s.disposed && answer.ok) { holder.patch(number, { news: null }); onSeen(projectId, number); } });
      }
    }

    // One change at a time; a refusal says why in the ticket's one line and puts the fields back.
    async function change(method, extra, after) {
      if (s.busy || s.disposed) return null;
      s.busy = true;
      s.note = '';
      render();
      const answer = await holder.send(method, number, extra);
      if (s.disposed) return answer;
      s.busy = false;
      if (answer.ok) { if (after) after(answer); } else {
        const conflict = answer.error?.reason === 'team_ticket_conflict';
        s.note = conflict ? conflictWords() : ctx().errorText(answer.error);
        delete s.last.facts;
        if (conflict) void holder.readTicket(number);
      }
      render();
      regainFocus();
      return answer;
    }
    // The ticket may be deleted elsewhere while a menu, a dialog or a request is open (JB-539).
    const update = (fields) => (ticket() ? change('ticketUpdate', { expected_rev: ticket().rev, ...fields }) : render());

    // Jenny's suggestion, taken or refused by this member: a change like any other (renderer-team-ticket-suggest.js draws it).
    async function decide(decision) {
      const suggestion = ticket()?.suggestion;
      if (!suggestion || s.busy || barredWhy()) return;
      s.busy = true;
      s.note = '';
      render();
      const answer = await store.call('ticketSuggestion', { team_id: teamId, project_id: projectId, id: suggestion.id, decision });
      if (s.disposed) return;
      s.busy = false;
      if (answer.ok && answer.ticket) holder.apply(answer.ticket);
      else { if (!answer.ok) s.note = ctx().errorText(answer.error); void holder.readTicket(number); }
      render();
    }

    async function copyLink() {
      let ok;
      try { await root.ownerDocument.defaultView.jennyShell.clipboard.writeText(links.tokenFor(teamId, projectId, number)); ok = true; } catch (_error) { ok = false; }
      if (s.disposed) return;
      s.note = ok ? jt('team.link.copied', 'Link copied') : jt('team.link.copyFailed', 'The link could not be copied.');
      render();
    }

    // The new chat says what it is about, in this member's name, then opens.
    async function openWork(answer, title) {
      links.remember(teamId, { project_id: projectId, number, title });
      store.reread(teamId);
      await store.call('conversationMessagePost', { team_id: teamId, project_id: projectId, session_id: answer.session_id,
        text: jt('team.tickets.workingOn', 'Working on this.') + ' ' + links.tokenFor(teamId, projectId, number) });
      if (s.disposed) return;
      if (!answer.linked) { s.note = jt('team.tickets.workNotLinked', 'The chat was made, but this ticket could not be linked to it.'); render(); return; }
      intent({ kind: 'conversation', sessionId: answer.session_id, fresh: true });
    }

    function remove() {
      if (!ticket()) { render(); return; }
      void change('ticketDelete', { expected_rev: ticket().rev }, () => { holder.remove(number); onDeleted(number); });
    }

    function openMenu(anchor) {
      const menu = inv().contextMenu || globalThis.inventoryContextMenu;
      const why = !on() ? data.offlineWhy() : project().role === 'admin' || project().role === 'owner' ? '' : jt('team.tickets.adminOnly', 'Only a project admin can delete a ticket.');
      menu?.show({ rootEl: anchor, anchorEl: anchor, restoreFocusTo: anchor, ariaLabel: anchor.getAttribute('aria-label'),
        items: [{ value: 'delete', label: jt('team.tickets.deleteTicket', 'Delete ticket'), danger: true, disabled: Boolean(why), description: why || undefined, action: remove }] });
    }

    // The box is empty as soon as it is sent, so nothing is sent twice; a refused comment comes back above what was typed since.
    async function sendComment() {
      const text = field().value.trim();
      if (!text || s.busy || commentWhy()) return;
      drafts.delete(number);
      field().value = '';
      const answer = await change('ticketComment', { text });
      if (answer.ok) return;
      const typed = drafts.get(number);
      drafts.set(number, typed ? text + '\n' + typed : text);
      const box = field(); // gone with the ticket
      if (!s.disposed && box) box.value = drafts.get(number);
    }

    function onClick(event) {
      const target = event.target.closest ? event.target.closest('[data-tk-act]') : null;
      if (!target || target.disabled || !root.contains(target)) return;
      const seq = Number(target.dataset.seq);
      const entry = () => (ticket()?.activity || []).find((one) => one.seq === seq);
      switch (target.dataset.tkAct) {
        case 'back': onBack(); return;
        case 'retry': void holder.readTicket(number); return;
        case 'comment': void sendComment(); return;
        case 'comment-edit': if (entry()) { s.editing = seq; s.confirming = 0; s.editText = entry().text; render(); root.querySelector('[data-tk-edit-field]')?.focus(); } return;
        case 'comment-delete': s.confirming = seq; s.editing = 0; render(); return;
        case 'comment-cancel': s.editing = 0; s.confirming = 0; render(); return;
        case 'comment-save': {
          const text = s.editText.trim();
          if (text) void change('ticketCommentEdit', { seq, text }, () => { s.editing = 0; });
          return;
        }
        case 'comment-confirm': void change('ticketCommentDelete', { seq }, () => { s.confirming = 0; }); return;
        case 'earlier': {
          const first = ticket()?.activity?.[0];
          if (first) void holder.send('ticketActivity', number, { before: first.seq }).then((answer) => { if (!s.disposed && answer.ok) holder.prepend(number, answer.activity, answer.more); });
          return;
        }
        case 'follow': if (!ticket()) { render(); return; } void change('ticketFollow', { on: !ticket().following }, (answer) => holder.patch(number, { following: answer.following })); return;
        case 'work': {
          const { title } = ticket() || {};
          void change('ticketWork', {}, (answer) => { void openWork(answer, title); });
          return;
        }
        case 'copy': void copyLink(); return;
        case 'suggest-accept': void decide('accept'); return;
        case 'suggest-dismiss': void decide('dismiss'); return;
        case 'source': if (ticket()?.source) openSource(ticket().source); return;
        case 'edit': form.openEdit({ ticket: ticket(), send: (fields) => holder.send('ticketUpdate', number, fields), current: () => ticket(), reread: () => holder.readTicket(number), onDone: regainFocus, onBack: regainFocus }); return;
        case 'menu': openMenu(target); return;
        case 'open-chat': intent({ kind: 'conversation', sessionId: target.dataset.session }); return;
        case 'open-file': intent({ kind: 'files', path: target.dataset.path }); return;
        default:
      }
    }

    function onChange(event) {
      const name = event.target.dataset?.tkField;
      if (!name || !ticket()) return;
      const value = event.target.value;
      if (name === 'label' && value === NEW_LABEL) {
        event.target.value = ticket().label || '';
        form.openLabel({ onDone: (label) => { void update({ label }); }, onBack: regainFocus });
        return;
      }
      if (name === 'due' && value && !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return; // a year still being typed
      void update({ [name]: name === 'state' ? value : value || null });
    }

    function onInput(event) {
      if (event.target.hasAttribute('data-tk-comment-field')) drafts.set(number, event.target.value);
      else if (event.target.hasAttribute('data-tk-edit-field')) s.editText = event.target.value;
    }

    function onKeydown(event) {
      if (event.isComposing) return;
      if (event.key === 'Enter' && !event.shiftKey && event.target.hasAttribute('data-tk-comment-field')) { event.preventDefault(); void sendComment(); }
      if (event.key === 'Escape' && event.target.hasAttribute('data-tk-edit-field')) { event.preventDefault(); event.stopPropagation(); s.editing = 0; render(); }
    }

    const listeners = [['focusin', (event) => { s.focused = focusKey(event.target.closest('select') || event.target); }], ['click', onClick], ['change', onChange], ['input', onInput], ['keydown', onKeydown]];
    for (const [type, handler] of listeners) root.addEventListener(type, handler);
    const setShown = (shown) => {
      const back = shown && !s.shown;
      s.shown = shown;
      data.setOnScreen(s, shown && !s.disposed ? { teamId, projectId, number } : null);
      if (back) render();
    };
    setShown(true);
    holder.watch(number);
    holder.readMembers();
    void holder.readLabels();
    render();

    return {
      number,
      projectId,
      render,
      setShown,
      focusTarget: () => root.querySelector('[data-tk-act="back"]'),
      dispose() {
        if (s.disposed) return;
        setShown(false);
        s.disposed = true;
        for (const [type, handler] of listeners) root.removeEventListener(type, handler);
        holder.watch(0);
        strings.clearHtml(root);
      },
    };
  }

  return { createTicketPane };
});
