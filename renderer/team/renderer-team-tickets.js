/* The Tickets view of a team project's page (row 272, slice S2): the tools (find, who, label, List or Board, New ticket),
 * the list in groups, the board with drag and drop, the admin's Deleted fold, and the one ticket opened over them
 * (renderer-team-ticket.js). Mounted by renderer-team-project-page.js in its own container, kept while the page lives.
 *
 * What it shows comes from the project's holder (renderer-team-tickets-data.js). The frame and the find field are built
 * once; the other parts are written only when their markup changed, and the focused control is found again. A drop moves
 * the card at once, sends one `ticketUpdate`, and on a refusal puts it back and says why. Host text is escaped. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('./renderer-team-tickets-data'), require('./renderer-team-ticket'), require('./renderer-team-ticket-form'));
    return;
  }
  root.rendererTeamTickets = factory(root.stringUtils, root.rendererTeamTicketsData, root.rendererTeamTicket, root.rendererTeamTicketForm);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (strings, data, ticketModule, formModule) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { escapeHtml } = strings;
  const { link, paint, skeleton, stateWord } = data;
  const inv = () => globalThis.inventory || {};
  const FIND_WAIT_MS = 250;
  const BOARD = Object.freeze(['todo', 'doing', 'review', 'done']);
  const BOARD_DONE = 20;
  const DRAWN = 100; // rows of one group drawn at a time; Show more draws as many again
  const views = new Map(); // `team|project` -> 'list' | 'board', while the app runs
  const fold = (act, label, open, dataset = {}) => inv().actionButton({ plain: true, className: 'team-label-fold', title: label, ariaExpanded: open, dataset: { 'tk-act': act, ...dataset },
    trustedHtml: '<span class="inv-disclosure-chevron" aria-hidden="true"></span><span>' + escapeHtml(label) + '</span>' });
  // My tickets counts the same news (resolved when used).
  const ticketsMine = () => globalThis.rendererTeamTicketsMine || (typeof require === 'function' ? require('./renderer-team-tickets-mine') : null);

  function createTicketsView({ root, inner, teamId, projectId, store, ctx }) {
    const viewKey = teamId + '|' + projectId;
    const s = { disposed: false, shown: false, open: 0, returnTo: 0, folded: new Set(), unfolded: new Set(), drawn: {}, status: '', undo: 0, last: {}, find: null,
      drag: 0, trashOpen: false, trash: null, online: true };
    let pane = null;
    const drafts = new Map(); // ticket number -> the unsent comment
    const call = (method, payload) => store.call(method, payload);
    const holder = data.createHolder({ call, teamId, projectId, onChange: () => draw() });
    const form = formModule.createForm({ doc: () => root.ownerDocument, call, errorText: (error) => ctx().errorText(error) });
    const view = () => views.get(viewKey) || 'list';
    const project = () => store.project(teamId, projectId) || {};
    const projectName = () => project().name || jt('team.projects.unnamed', 'A project');
    const online = () => ctx().team.state === 'online';
    const writes = () => data.canWrite(project().role, ctx().team.role);
    const writeWhy = () => (!online() ? data.offlineWhy() : writes() ? '' : data.readerWhy());
    const admin = () => project().role === 'admin' || project().role === 'owner';

    paint(root, '<div data-tk-part="ticket" hidden></div><div data-tk-part="listing"><div class="tk-tools" data-tk-tools hidden><div class="tk-tools__find">'
      + globalThis.inventoryTextField({ id: 'teamTicketsFind', ariaLabel: jt('team.tickets.find', 'Find a ticket'), placeholder: jt('team.tickets.find', 'Find a ticket'), maxLength: 120, dataset: { 'tk-find': 'true' } })
      + '</div><div data-tk-part="who"></div><div data-tk-part="label"></div><div class="tk-tools__end" data-tk-part="end"></div></div>'
      + '<p class="team-set-note" role="status" data-tk-status hidden></p><div data-tk-part="body"></div><p class="tk-why" data-tk-part="foot"></p></div>'
      + '<p class="sr-only" aria-live="polite" data-tk-live></p>');
    const q = (selector) => root.querySelector(selector);
    const els = { ticket: q('[data-tk-part="ticket"]'), listing: q('[data-tk-part="listing"]'), tools: q('[data-tk-tools]'), who: q('[data-tk-part="who"]'),
      label: q('[data-tk-part="label"]'), end: q('[data-tk-part="end"]'), status: q('[data-tk-status]'), body: q('[data-tk-part="body"]'), foot: q('[data-tk-part="foot"]'), live: q('[data-tk-live]') };
    const findField = () => q('[data-tk-find]');

    function write(name, html) {
      if (s.last[name] === html) return;
      const el = els[name];
      const doc = root.ownerDocument;
      const before = doc.activeElement;
      const key = before && el.contains(before) ? { id: before.id, act: before.dataset.tkAct, n: before.dataset.n, group: before.dataset.group, value: before.dataset.value } : null;
      paint(el, html);
      s.last[name] = html;
      if (!key) return;
      const again = (key.id && doc.getElementById(key.id)) || (key.value && el.querySelector('[data-value="' + key.value + '"]'))
        || [...el.querySelectorAll('[data-tk-act]')].find((node) => node.dataset.tkAct === key.act && node.dataset.n === key.n && node.dataset.group === key.group);
      if (again && !again.disabled) again.focus({ preventScroll: true });
    }

    // ------------------------------------------------------------ what is read when

    // A closed group is read when it is unfolded, on the board, under a find, or for the counts under a filter.
    function ensureClosed() {
      const { find } = holder.filters();
      for (const name of data.CLOSED) {
        const needed = s.unfolded.has(name) || Boolean(find.trim()) || (name === 'done' && (view() === 'board' || holder.filtered()));
        const g = holder.closed(name);
        if (needed && !s.find && !g.loading && (g.stale || (!g.loaded && !g.error))) void holder.readClosed(name);
      }
    }

    function closedCount(name) {
      const g = holder.closed(name);
      if (!holder.filtered()) return (holder.counts() || {})[name] || 0;
      if (g.fresh) return g.next ? (g.counts || {})[name] || 0 : g.rows.length;
      const done = holder.closed('done');
      return done.fresh ? (done.counts || {})[name] || 0 : 0;
    }

    function refresh() {
      void holder.readOpen();
      for (const name of data.CLOSED) if (holder.closed(name).loaded) void holder.readClosed(name);
      if (s.open) void holder.readTicket(s.open);
    }

    // ------------------------------------------------------------ markup

    function toolsHtml() {
      const c = ctx();
      const me = c.team.member_id;
      const filters = holder.filters();
      const others = (holder.members() || []).filter((m) => m.member_id !== me && data.canWrite(m.role, '')).map((m) => ({ value: m.member_id, label: c.nameOf(m.member_id) }));
      const who = [{ value: '', label: jt('team.tickets.anyone', 'Anyone') }, { value: me, label: jt('team.tickets.mine', 'Mine') }, { value: 'none', label: jt('team.tickets.nobody', 'Nobody') }, ...others];
      const labels = [{ value: '', label: jt('team.tickets.anyLabel', 'Any label') }, ...holder.labels().map((label) => ({ value: label, label }))];
      const why = writeWhy();
      return {
        who: inv().selectField({ id: 'teamTicketsWho', ariaLabel: jt('team.tickets.who', 'Who has it'), value: filters.who, options: who, dataset: { 'tk-filter': 'who' } }),
        label: inv().selectField({ id: 'teamTicketsLabel', ariaLabel: jt('team.tickets.label', 'Label'), value: filters.label, options: labels, dataset: { 'tk-filter': 'label' } }),
        end: inv().segmentedControl({ id: 'teamTicketsView', className: 'inv-segmented--compact', ariaLabel: jt('team.tickets.view', 'View'), value: view(),
          options: [{ value: 'list', label: jt('team.tickets.list', 'List') }, { value: 'board', label: jt('team.tickets.board', 'Board') }] })
          + inv().actionButton({ label: jt('team.tickets.newTicket', 'New ticket'), variant: 'primary', size: 'sm', disabled: Boolean(why),
            title: why || jt('team.tickets.newTicketTitle', 'Make a ticket in {project}', { project: projectName() }), dataset: { 'tk-act': 'new' } }),
      };
    }

    const noMatch = () => '<p class="team-page__fact">' + escapeHtml(jt('team.tickets.noMatch', 'No tickets match.')) + ' ' + link('clear', jt('team.tickets.clear', 'Clear the filters')) + '</p>';
    const openRows = () => holder.open().rows.filter((row) => !data.isClosed(row.state) && holder.passes(row));
    const limitOf = (state) => s.drawn[state] || DRAWN;
    const moreLink = (state) => '<p>' + link('more', jt('team.tickets.showMore', 'Show more'), { group: state }) + '</p>';
    const failed = (error, act, dataset) => '<p class="team-set-note" role="status">' + escapeHtml(ctx().errorText(error)) + ' ' + link(act, jt('team.tickets.retry', 'Try again'), dataset) + '</p>';

    function groupHtml(state, rows) {
      const closed = data.isClosed(state);
      const g = closed ? holder.closed(state) : null;
      const finding = Boolean(holder.filters().find.trim());
      const open = finding || (closed ? s.unfolded.has(state) : !s.folded.has(state));
      const count = closed ? closedCount(state) : rows.length;
      if (!count) return '';
      const list = closed ? (g.fresh || !g.stale ? g.rows : []) : rows;
      let body = '';
      if (open) {
        body = list.slice(0, limitOf(state)).map((row) => data.rowHtml(row, { ctx: ctx() })).join('');
        if (list.length > limitOf(state)) body += moreLink(state);
        else if (closed && g.loading) body += skeleton();
        else if (closed && g.error) body += failed(g.error, 'more', { group: state });
        else if (closed && g.next) body += moreLink(state);
      }
      return '<section class="tk-group" data-tk-group="' + state + '"><h3 class="tk-group__head">' + fold('fold', stateWord(state), open, { group: state })
        + '<span class="team-set-count">' + escapeHtml(count) + '</span></h3>' + body + '</section>';
    }

    function listHtml() {
      const rows = openRows();
      const groups = data.LIST_ORDER.map((state) => groupHtml(state, data.isClosed(state) ? [] : rows.filter((row) => row.state === state))).join('');
      const waiting = data.CLOSED.some((name) => holder.closed(name).loading);
      return '<div data-tk-list="true">' + (groups || (waiting ? skeleton() : noMatch())) + '</div>';
    }

    function boardHtml() {
      const open = openRows();
      const done = holder.closed('done');
      const columns = BOARD.map((state) => {
        const rows = state === 'done' ? (done.stale ? [] : done.rows.filter(holder.passes).slice(0, BOARD_DONE)) : open.filter((row) => row.state === state);
        const count = state === 'done' ? closedCount('done') : rows.length;
        let more = state !== 'done' && rows.length > limitOf(state) ? moreLink(state) : '';
        if (state === 'done') {
          const wont = closedCount('wont');
          if (done.loading && !rows.length) more += skeleton();
          if (done.error) more += failed(done.error, 'more', { group: 'done' });
          if (count > rows.length && !done.loading) more += '<p class="tk-why">' + escapeHtml(jt('team.tickets.moreInList', '{count} more, in the list', { count: count - rows.length })) + '</p>';
          if (wont) more += '<p class="tk-why">' + escapeHtml(jt('team.tickets.wontInList', '{count} won’t do, in the list', { count: wont })) + '</p>';
        }
        return '<section class="tk-col" data-tk-col="' + state + '" aria-label="' + escapeHtml(stateWord(state)) + '"><h3 class="tk-col__head">' + escapeHtml(stateWord(state))
          + ' <span class="team-set-count">' + escapeHtml(count) + '</span></h3>' + rows.slice(0, limitOf(state)).map((row) => data.cardHtml(row, ctx())).join('') + more + '</section>';
      });
      return '<div class="tk-board" data-tk-board>' + columns.join('') + '</div>';
    }

    function trashHtml() {
      if (!admin() || view() !== 'list') return '';
      let body = '';
      if (s.trashOpen) {
        if (!s.trash) body = skeleton();
        else if (s.trash.error) body = failed(s.trash.error, 'trash-retry', {});
        else if (!s.trash.rows.length) body = '<p class="team-page__fact">' + escapeHtml(jt('team.tickets.noDeleted', 'Nothing was deleted in the last 7 days.')) + '</p>';
        else body = s.trash.rows.map((row) => '<div class="tk-trash-row"><span class="tk-num">#' + escapeHtml(row.number) + '</span><span class="team-row__name" dir="auto">' + escapeHtml(row.title) + '</span>'
          + inv().actionButton({ label: jt('team.tickets.restore', 'Restore'), plain: true, className: 'tk-link', disabled: !online(), title: jt('team.tickets.restoreOne', 'Restore #{number}', { number: row.number }), ariaLabel: jt('team.tickets.restoreOne', 'Restore #{number}', { number: row.number }),
            dataset: { 'tk-act': 'restore', n: String(row.number) } }) + '</div>').join('');
      }
      return '<section class="tk-group" data-tk-group="deleted"><h3 class="tk-group__head">' + fold('trash', jt('team.tickets.deletedFold', 'Deleted'), s.trashOpen) + '</h3>' + body + '</section>';
    }

    function emptyHtml() {
      const why = writeWhy();
      return '<div data-tk-empty="true"><p class="team-page__fact">' + escapeHtml(jt('team.tickets.empty', 'No tickets in {project} yet. A ticket is one thing to do: who has it, how far it is, and the chats and files that did it.', { project: projectName() }))
        + '</p><div class="team-page__acts">' + inv().actionButton({ label: jt('team.tickets.newTicket', 'New ticket'), variant: 'primary', size: 'sm', disabled: Boolean(why), title: why || undefined, dataset: { 'tk-act': 'new' } })
        + '</div><p class="tk-why">' + escapeHtml(why || jt('team.tickets.emptyHint', 'You can also make one from any message: open its menu and choose Make a ticket.')) + '</p></div>';
    }

    const isEmpty = () => {
      const counts = holder.counts();
      return holder.open().loaded && !holder.filtered() && !holder.open().rows.length && Boolean(counts) && data.STATES.every((state) => !counts[state]);
    };

    // ------------------------------------------------------------ drawing

    function layout() {
      if (!inner) return;
      inner.classList.toggle('team-page__inner--tickets', s.shown);
      inner.classList.toggle('team-page__inner--board', s.shown && view() === 'board' && !s.open);
    }

    function draw() {
      if (s.disposed) return;
      ensureClosed();
      els.ticket.hidden = !s.open;
      els.listing.hidden = Boolean(s.open);
      layout();
      if (pane) pane.render();
      if (!s.shown || s.open) return; // the list is drawn when it is seen again
      const open = holder.open();
      const empty = isEmpty();
      els.tools.hidden = !open.loaded || empty;
      if (!els.tools.hidden) for (const [name, html] of Object.entries(toolsHtml())) write(name, html);
      const shown = () => (empty ? emptyHtml() : view() === 'board' ? boardHtml() : listHtml()) + trashHtml();
      write('body', open.loaded ? shown() : open.error ? failed(open.error, 'reload') : skeleton());
      for (const card of els.body.querySelectorAll('.tk-card')) card.setAttribute('draggable', String(!writeWhy()));
      const words = s.status || (online() ? '' : data.offlineWhy());
      const status = escapeHtml(words) + (s.undo ? ' ' + link('undo', jt('team.tickets.undo', 'Undo')) : '');
      if (s.last.status !== status) { paint(els.status, status); s.last.status = status; }
      els.status.hidden = !words;
      write('foot', empty ? '' : escapeHtml(jt('team.tickets.foot', 'Shared with the members of {project}. The host can read them.', { project: projectName() })));
    }

    function say(words, undo = 0) { s.status = words; s.undo = undo; draw(); }

    // ------------------------------------------------------------ one ticket

    function openTicket(number) {
      if (s.disposed || !Number.isSafeInteger(number) || number <= 0) return;
      pane?.dispose();
      s.open = number;
      s.returnTo = number;
      s.status = '';
      s.undo = 0;
      pane = ticketModule.createTicketPane({ root: els.ticket, holder, number, store, ctx, form, drafts, backLabel: jt('team.tickets.tab', 'Tickets'),
        onBack: closeTicket, onSeen: (_project, read) => ticketsMine()?.seen(teamId, projectId, read), onDeleted: (gone) => { closeTicket(); say(jt('team.tickets.deletedOne', 'Deleted #{number}.', { number: gone }), gone); } });
      if (!s.shown) pane.setShown(false);
      draw();
      pane.focusTarget()?.focus({ preventScroll: true });
    }

    function focusRow(number) {
      const target = els.body.querySelector('[data-tk-act="open"][data-n="' + number + '"]') || els.body.querySelector('button:not([disabled])') || q('[data-tk-act="new"]:not([disabled])');
      target?.focus({ preventScroll: true });
    }
    function closeTicket() {
      if (!pane) return;
      pane.dispose();
      pane = null;
      s.open = 0;
      draw();
      focusRow(s.returnTo);
    }

    // ------------------------------------------------------------ changes

    // A drop: the card moves at once; a refusal puts it back and says why.
    async function move(number, state) {
      const row = holder.row(number);
      if (!row || row.state === state || writeWhy() || !BOARD.includes(state)) return;
      const before = { state: row.state, closed_at: row.closed_at };
      const rev = row.rev;
      s.status = '';
      s.undo = 0;
      els.live.textContent = '';
      holder.patch(number, { state, closed_at: state === 'done' ? new Date().toISOString() : null });
      const answer = await holder.send('ticketUpdate', number, { expected_rev: rev, state });
      if (s.disposed) return;
      if (answer.ok) { els.live.textContent = jt('team.tickets.moved', 'Moved #{number} to {state}.', { number, state: stateWord(state) }); draw(); return; }
      holder.patch(number, before);
      const conflict = answer.error?.reason === 'team_ticket_conflict';
      say(conflict ? data.conflictWords() : ctx().errorText(answer.error));
      if (conflict) void holder.readTicket(number);
    }

    async function readTrash() {
      const answer = await call('ticketsTrash', { team_id: teamId, project_id: projectId });
      if (s.disposed) return;
      s.trash = answer.ok ? { rows: answer.tickets || [] } : { rows: [], error: answer.error };
      draw();
    }

    async function restore(number) {
      const answer = await holder.send('ticketRestore', number);
      if (s.disposed) return;
      if (!answer.ok) { say(ctx().errorText(answer.error)); return; }
      holder.apply(answer.ticket, 'restored');
      if (s.trash) s.trash = { rows: s.trash.rows.filter((row) => row.number !== number) };
      say('');
      focusRow(number);
    }

    function newTicket() {
      if (writeWhy()) return;
      const c = ctx();
      form.openNew({ teamId, projects: [{ id: projectId, name: projectName() }], me: c.team.member_id, nameOf: c.nameOf,
        membersOf: () => call('projectMembers', { team_id: teamId, project_id: projectId }).then((answer) => (answer.ok ? answer.members : [])),
        onDone: (ticket) => { if (!s.disposed) { holder.apply(ticket, 'created'); focusRow(ticket.number); } } });
    }

    function clearFilters() {
      clearTimeout(s.find);
      s.find = null;
      holder.setFilters({ who: '', label: '', find: '' });
      findField().value = '';
      draw();
      findField().focus();
    }

    // ------------------------------------------------------------ events

    function onClick(event) {
      const target = event.target.closest ? event.target.closest('[data-tk-act]') : null;
      // The ticket's own controls are the pane's.
      if (!target || target.disabled || !els.listing.contains(target)) return;
      const number = Number(target.dataset.n);
      const state = target.dataset.group;
      switch (target.dataset.tkAct) {
        case 'open': openTicket(number); return;
        case 'new': newTicket(); return;
        case 'clear': clearFilters(); return;
        case 'reload': void holder.readOpen(); return;
        case 'fold': {
          const set = data.isClosed(state) ? s.unfolded : s.folded;
          if (!holder.filters().find.trim()) { if (!set.delete(state)) set.add(state); draw(); }
          return;
        }
        case 'more': {
          const held = data.isClosed(state) ? holder.closed(state) : null;
          const here = held ? held.rows.length : Infinity;
          s.drawn[state] = limitOf(state) + (held?.error ? 0 : DRAWN);
          if (held && (held.error || (held.next && here < s.drawn[state]))) void holder.readClosed(state, { more: Boolean(held.next) }); else draw();
          return;
        }
        case 'trash': s.trashOpen = !s.trashOpen; s.trash = null; draw(); if (s.trashOpen) void readTrash(); return;
        case 'trash-retry': s.trash = null; draw(); void readTrash(); return;
        case 'restore': case 'undo': void restore(target.dataset.tkAct === 'undo' ? s.undo : number); return;
        default:
      }
    }

    function onChange(event) {
      const key = event.target.dataset?.tkFilter;
      if (!key) return;
      holder.setFilters({ [key]: event.target.value });
      draw();
    }

    function onInput(event) {
      if (!event.target.hasAttribute('data-tk-find')) return;
      const value = event.target.value.slice(0, 120);
      clearTimeout(s.find);
      s.find = setTimeout(() => { s.find = null; draw(); }, FIND_WAIT_MS);
      holder.setFilters({ find: value }); // the open rows follow at once; the host is asked after the pause
      draw();
    }

    function onSegment(event) {
      if (event.detail?.id !== 'teamTicketsView') return;
      views.set(viewKey, event.detail.value === 'board' ? 'board' : 'list');
      draw();
    }

    function onKeydown(event) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || !s.open) return;
      // A field being typed in, or an open list, keeps its Esc; a closed list and the date have nothing to take back.
      if (event.target.closest && event.target.closest('input:not([type="date"]), textarea, option')) return;
      event.preventDefault();
      event.stopPropagation();
      closeTicket();
    }

    const column = (event) => (s.drag && event.target.closest ? event.target.closest('[data-tk-col]') : null);
    const unmark = () => { for (const el of els.body.querySelectorAll('[data-tk-col][data-over]')) el.removeAttribute('data-over'); };
    function onDragStart(event) {
      const card = event.target.closest ? event.target.closest('.tk-card') : null;
      if (!card || writeWhy()) return;
      s.drag = Number(card.dataset.n);
      event.dataTransfer?.setData('text/plain', String(s.drag));
    }
    function onDragOver(event) {
      const col = column(event);
      if (!col) return;
      event.preventDefault();
      if (col.getAttribute('data-over') !== 'true') { unmark(); col.setAttribute('data-over', 'true'); }
    }
    function onDrop(event) {
      const col = column(event);
      if (!col) return;
      event.preventDefault();
      const number = s.drag;
      s.drag = 0;
      unmark();
      void move(number, col.dataset.tkCol);
    }
    function onDragEnd() { s.drag = 0; unmark(); }

    const listeners = [['click', onClick], ['change', onChange], ['input', onInput], ['inv-segmented-change', onSegment], ['keydown', onKeydown],
      ['dragstart', onDragStart], ['dragover', onDragOver], ['drop', onDrop], ['dragend', onDragEnd]];
    for (const [type, handler] of listeners) root.addEventListener(type, handler);
    s.online = online();
    holder.readMembers();
    void holder.readOpen();

    return {
      update(change) {
        if (s.disposed || !change || change.team_id !== teamId) return;
        if (change.type === 'tickets') {
          holder.hear(change);
          if (s.trashOpen && change.project_id === projectId && (change.change === 'deleted' || change.change === 'restored')) void readTrash();
          return;
        }
        if (change.type !== 'projects' && change.type !== 'roster') return;
        const now = online();
        const back = now && !s.online;
        s.online = now;
        if (back) refresh();
        draw();
      },
      open: openTicket,
      setShown(shown) {
        if (s.disposed || s.shown === shown) return;
        s.shown = shown;
        pane?.setShown(shown);
        layout();
        if (shown) draw();
      },
      focusTarget: () => (pane ? pane.focusTarget() : els.body.querySelector('button:not([disabled])')),
      resources: () => ({ listeners: s.disposed ? 0 : listeners.length, timer: s.find !== null, ticket: s.open }),
      dispose() {
        if (s.disposed) return;
        pane?.dispose();
        pane = null;
        s.disposed = true;
        clearTimeout(s.find);
        holder.dispose();
        form.dispose();
        for (const [type, handler] of listeners) root.removeEventListener(type, handler);
        if (inner) inner.classList.remove('team-page__inner--tickets', 'team-page__inner--board');
        strings.clearHtml(root);
      },
    };
  }

  return { createTicketsView };
});
