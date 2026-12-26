/* My tickets (row 272, slice S2): the row under Overview in the team's column with the number of your tickets that have
 * news, and its page: what you have in every project, grouped by state with the project's name, then "Following, with
 * news". A ticket opens in the page itself (renderer-team-ticket.js).
 *
 * The page is shown as `proj:tickets-mine`, so the tab draws it like a project page; which team shows it is kept here.
 * `ticketsMine` is read once when a team is online with tickets on, and again after its pushes, at most once in two
 * seconds. Nothing is kept once the tab lets go. Host text is untrusted: every title and name is escaped. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('./renderer-team-tickets-data'), require('./renderer-team-ticket'), require('./renderer-team-ticket-form'),
      require('./renderer-team-message-row'), require('../shell/renderer-settings-team-strings'));
    return;
  }
  root.rendererTeamTicketsMine = factory(root.stringUtils, root.rendererTeamTicketsData, root.rendererTeamTicket, root.rendererTeamTicketForm,
    root.rendererTeamMessageRow, root.rendererSettingsTeamStrings);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (strings, data, ticketModule, formModule, rows, words) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { escapeHtml } = strings;
  const { paint, stateWord } = data;
  const inv = () => globalThis.inventory || {};
  const PAGE = 'proj:tickets-mine';
  const READ_GAP_MS = 2000;
  const GLYPH = '<svg viewBox="0 0 16 16"><path d="M2.5 5h11v2a1 1 0 0 0 0 2v2h-11V9a1 1 0 0 0 0-2zM9.5 5v6"/></svg>';
  const title = () => jt('team.tickets.myTickets', 'My tickets');

  // ---------------------------------------------------------------- which team shows the page

  const shown = new Set();
  const show = (teamId) => { shown.add(teamId); };
  const hide = (teamId) => { shown.delete(teamId); };

  // The tab's listing with this page in place of the channel, unless a project page or conversation was opened since.
  function listing(team, base) {
    if (!team || !shown.has(team.team_id)) return base;
    if (/^(proj|conv):/.test(String(base.channelId))) { hide(team.team_id); return base; }
    return { ...base, channelId: PAGE, direct: null, notifyReady: false, row: null };
  }

  // ---------------------------------------------------------------- what is mine, per team

  const teams = new Map(); // team id -> { rows, loading, again, stale, timer, last, error }
  const watchers = new Set();
  let holds = 0;
  let off = null;
  // The project store (resolved when used).
  const store = () => (globalThis.rendererTeamProjectStore || (typeof require === 'function' ? require('./renderer-team-project-store') : null)).getProjectStore();
  const entryOf = (teamId) => {
    if (!teams.has(teamId)) teams.set(teamId, { rows: null, loading: false, again: false, stale: false, timer: null, last: 0, error: null });
    return teams.get(teamId);
  };
  const tell = () => { for (const fn of [...watchers]) fn(); };
  const stateOf = (teamId) => { const s = store(); return typeof s.team === 'function' ? s.team(teamId) : null; };
  const on = (teamId) => data.availability(stateOf(teamId)) === 'on';
  const newsCount = (teamId) => ((teams.get(teamId) || {}).rows || []).filter((row) => row.news).length;

  function read(teamId) {
    const entry = entryOf(teamId);
    if (entry.loading) { entry.again = true; return; }
    entry.loading = true;
    entry.stale = false;
    entry.last = Date.now();
    void store().call('ticketsMine', { team_id: teamId }).then((answer) => {
      if (teams.get(teamId) !== entry) return;
      entry.loading = false;
      if (answer.ok) { entry.rows = (answer.tickets || []).filter((row) => row && Number.isSafeInteger(row.number)); entry.error = null; } else entry.error = answer.error;
      tell();
      if (entry.again) { entry.again = false; later(teamId); }
    });
  }
  // After pushes: at most one read in two seconds.
  function later(teamId) {
    if (!holds || !on(teamId)) return;
    const entry = entryOf(teamId);
    if (entry.loading) { entry.again = true; return; }
    if (entry.timer !== null) return;
    entry.timer = setTimeout(() => { entry.timer = null; if (teams.get(teamId) === entry) read(teamId); }, Math.max(0, entry.last + READ_GAP_MS - Date.now()));
  }
  function ensure(teamId) {
    if (!holds || !on(teamId)) return;
    const entry = entryOf(teamId);
    if (!entry.loading && (entry.stale || (entry.rows === null && !entry.error))) read(teamId);
  }
  function drop(teamId) {
    const entry = teams.get(teamId);
    if (entry && entry.timer !== null) clearTimeout(entry.timer);
    teams.delete(teamId);
  }

  function watch(fn) { watchers.add(fn); return () => watchers.delete(fn); }
  // The tab's hold: reads follow the project store's changes while the Team tab is shown.
  function hold(onChange) {
    holds += 1;
    const unwatch = watch(onChange);
    if (!off && typeof store().subscribe === 'function') {
      off = store().subscribe((change) => {
        if (!change) return;
        if (change.type === 'projects') ensure(change.team_id);
        else if (change.type === 'tickets') later(change.team_id);
        else if (change.type === 'gone') { drop(change.team_id); hide(change.team_id); tell(); }
      });
    }
    return [() => {
      unwatch();
      holds = Math.max(0, holds - 1);
      if (holds) return;
      off?.();
      off = null;
      for (const teamId of [...teams.keys()]) drop(teamId);
    }];
  }
  // A team that went offline is read again when it is back.
  function sync(list) {
    for (const team of list || []) {
      if (team.state !== 'online') { if (teams.has(team.team_id)) Object.assign(teams.get(team.team_id), { stale: true, error: null }); } else ensure(team.team_id);
    }
  }
  // A ticket's news was read, here or on the project's own page: the number goes down at once.
  function seen(teamId, projectId, number) {
    const entry = teams.get(teamId);
    if (!entry || !entry.rows) return;
    entry.rows = entry.rows.map((row) => (row.project_id === projectId && row.number === number ? { ...row, news: null } : row));
    tell();
  }

  // ---------------------------------------------------------------- the row in the column

  function rowHtml(vm) {
    if (!vm.team) return '';
    const teamId = vm.team.team_id;
    ensure(teamId);
    const why = data.whyNot(data.availability(stateOf(teamId)));
    const count = why ? 0 : newsCount(teamId);
    const label = count ? jt('team.tickets.myTicketsNews', 'My tickets, {count} with news', { count }) : title();
    return inv().actionButton({
      plain: true, className: 'team-row team-row--link team-ov-row', ariaLabel: label, title: why || label, disabled: Boolean(why), dataset: { 'team-tab-action': 'tickets-mine' },
      attrs: { 'aria-current': vm.channelId === PAGE ? 'true' : 'false', 'data-unread': count ? 'true' : null },
      trustedHtml: '<span class="team-row__glyph" aria-hidden="true">' + GLYPH + '</span><span class="team-row__name">' + escapeHtml(title()) + '</span>'
        + (count ? '<span class="team-count" data-mention="true" aria-hidden="true">' + escapeHtml(count) + '</span>' : ''),
    });
  }

  // ---------------------------------------------------------------- the page

  function createPage({ root, teamId, team, people, showList = '' }) {
    const s = { disposed: false, projectId: '', returnTo: null, status: '', undo: null, last: null };
    let pane = null;
    let holder = null;
    const drafts = new Map(); // `project|number` -> the unsent comment
    const call = (method, payload) => store().call(method, payload);
    const ctx = () => {
      const frame = people();
      const roster = frame.people || [];
      return { team: team() || { team_id: teamId, member_id: '', state: 'stopped' }, roster, nameOf: (id) => frame.nameOf(id),
        avatarOf: (id) => { const m = roster.find((one) => one.member_id === id); return m ? { icon: m.avatar_icon ?? null, color: m.avatar_color ?? null } : null; },
        timeText: (ms) => rows.timeText(ms), errorText: words.errorText };
    };
    const form = formModule.createForm({ doc: () => root.ownerDocument, call, errorText: words.errorText });

    const back = jt('team.chat.back', 'Back to the list');
    paint(root, '<header class="team-head">' + inv().actionButton({ plain: true, className: 'team-icon-btn team-back', ariaLabel: back, title: back, dataset: { 'team-tab-action': 'back' },
      trustedHtml: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 3.5L5 8l4.5 4.5"/></svg>' }) + showList + '<h2 class="team-head__name">' + escapeHtml(title()) + '</h2>'
      + '<span class="team-head__sub">' + escapeHtml(jt('team.tickets.mineSub', 'Everything you have, in every project')) + '</span></header>'
      + '<div class="team-page"><div class="team-page__inner team-page__inner--tickets"><div data-tk-part="ticket" hidden></div><div data-tk-part="listing"></div></div></div>');
    const ticketEl = root.querySelector('[data-tk-part="ticket"]');
    const listEl = root.querySelector('[data-tk-part="listing"]');

    const projectName = (projectId) => (store().project(teamId, projectId) || {}).name || jt('team.projects.unnamed', 'A project');
    const group = (name, label, list) => (list.length ? '<section class="tk-group" data-tk-group="' + name + '"><h3 class="tk-group__head"><span class="tk-group__word">' + escapeHtml(label)
      + '</span><span class="team-set-count">' + escapeHtml(list.length) + '</span></h3>'
      + list.map((row) => data.rowHtml(row, { ctx: ctx(), mine: true, projectName: projectName(row.project_id) })).join('') + '</section>' : '');

    function listHtml() {
      const entry = teams.get(teamId) || { rows: null };
      const why = data.whyNot(data.availability(stateOf(teamId)));
      const status = s.status ? '<p class="team-set-note" role="status">' + escapeHtml(s.status) + (s.undo ? ' '
        + inv().actionButton({ label: jt('team.tickets.undo', 'Undo'), plain: true, className: 'tk-link', dataset: { 'tk-act': 'undo' } }) : '') + '</p>' : '';
      if (why) return '<p class="team-page__fact">' + escapeHtml(why) + '</p>';
      if (!entry.rows) {
        return entry.error ? '<p class="team-set-note" role="status">' + escapeHtml(words.errorText(entry.error)) + ' '
          + inv().actionButton({ label: jt('team.tickets.retry', 'Try again'), plain: true, className: 'tk-link', dataset: { 'tk-act': 'reload' } }) + '</p>'
          : data.skeleton();
      }
      const me = ctx().team.member_id;
      const have = entry.rows.filter((row) => row.assignee === me);
      const groups = data.LIST_ORDER.map((state) => group(state, stateWord(state), have.filter((row) => row.state === state))).join('')
        + group('following', jt('team.tickets.followingNews', 'Following, with news'), entry.rows.filter((row) => row.assignee !== me && row.news));
      return status + '<div data-tk-list="true">' + (groups || '<p class="team-page__fact">' + escapeHtml(jt('team.tickets.mineEmpty', 'You have no tickets, and nothing you follow has news.')) + '</p>') + '</div>'
        + '<p class="tk-why">' + escapeHtml(jt('team.tickets.mineFoot', 'Each ticket is shared with the members of its project. The host can read them.')) + '</p>';
    }

    const rowButton = (at) => at && listEl.querySelector('[data-tk-act="open"][data-project="' + at.projectId + '"][data-n="' + at.number + '"]');

    function draw() {
      if (s.disposed) return;
      ticketEl.hidden = !pane;
      listEl.hidden = Boolean(pane);
      if (pane) pane.render();
      const html = listHtml();
      if (html === s.last) return;
      const active = root.ownerDocument.activeElement;
      const at = active && listEl.contains(active) && active.dataset.tkAct === 'open' ? { projectId: active.dataset.project, number: active.dataset.n } : null;
      paint(listEl, html);
      s.last = html;
      rowButton(at)?.focus({ preventScroll: true });
    }

    function close() {
      if (!pane) return;
      pane.dispose();
      holder.dispose();
      pane = holder = null;
      draw();
      (rowButton(s.returnTo) || listEl.querySelector('button:not([disabled])') || root.querySelector('.team-back'))?.focus({ preventScroll: true });
    }

    function openTicket(projectId, number) {
      pane?.dispose();
      holder?.dispose();
      s.returnTo = { projectId, number };
      s.status = '';
      s.undo = null;
      holder = data.createHolder({ call, teamId, projectId, onChange: draw });
      const key = projectId + '|';
      const kept = { get: (n) => drafts.get(key + n), set: (n, text) => drafts.set(key + n, text), delete: (n) => drafts.delete(key + n) };
      pane = ticketModule.createTicketPane({ root: ticketEl, holder, number, store: store(), ctx, form, drafts: kept, backLabel: title(), onBack: close,
        onSeen: (project, gone) => seen(teamId, project, gone),
        onDeleted: () => { s.status = jt('team.tickets.deletedOne', 'Deleted #{number}.', { number }); s.undo = { projectId, number }; close(); later(teamId); } });
      draw();
      pane.focusTarget()?.focus({ preventScroll: true });
    }

    async function restore() {
      const at = s.undo;
      if (!at) return;
      const answer = await call('ticketRestore', { team_id: teamId, project_id: at.projectId, number: at.number });
      if (s.disposed) return;
      s.status = answer.ok ? '' : words.errorText(answer.error);
      s.undo = null;
      if (answer.ok) later(teamId);
      draw();
    }

    function onClick(event) {
      const target = event.target.closest ? event.target.closest('[data-tk-act]') : null;
      if (!target || target.disabled || !listEl.contains(target)) return;
      if (target.dataset.tkAct === 'open') openTicket(target.dataset.project, Number(target.dataset.n));
      else if (target.dataset.tkAct === 'undo') void restore();
      else if (target.dataset.tkAct === 'reload') { entryOf(teamId).error = null; read(teamId); draw(); }
    }
    function onKeydown(event) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || !pane) return;
      if (event.target.closest && event.target.closest('input, textarea, select')) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }

    const listeners = [['click', onClick], ['keydown', onKeydown]];
    for (const [type, handler] of listeners) root.addEventListener(type, handler);
    const unwatch = watch(draw);
    s.online = ctx().team.state === 'online';
    ensure(teamId);
    draw();

    return {
      update(change) {
        if (s.disposed || !change || change.team_id !== teamId) return;
        if (change.type === 'tickets') holder?.hear(change);
        const now = ctx().team.state === 'online';
        if (now && !s.online && pane) void holder.readTicket(s.returnTo.number); // what was missed meanwhile
        s.online = now;
        draw();
      },
      open() {},
      focusTarget: () => (pane ? pane.focusTarget() : listEl.querySelector('button:not([disabled])') || root.querySelector('.team-back')),
      resources: () => ({ listeners: s.disposed ? 0 : listeners.length, ticket: Boolean(pane) }),
      dispose() {
        if (s.disposed) return;
        pane?.dispose();
        holder?.dispose();
        pane = holder = null;
        s.disposed = true;
        unwatch();
        form.dispose();
        for (const [type, handler] of listeners) root.removeEventListener(type, handler);
      },
    };
  }

  return { PAGE, show, hide, listing, hold, sync, seen, rowHtml, newsCount, createPage };
});
