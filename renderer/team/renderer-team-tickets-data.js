/* Team project tickets (row 272, slice S2): the words, the due date, the filters and the order, and one holder of a
 * project's tickets for the Tickets view (renderer-team-tickets.js), one ticket (renderer-team-ticket.js) and My tickets.
 *
 * Reads: the open tickets when the view opens (every page, at most ten); a closed group when it is first needed, one page at
 * a time. A `tickets` change reads that ONE ticket again (`ticketGet`, single flight per number), never the list; a change
 * older than the revision held is ignored; a ticket the host no longer has is dropped. An answer for a holder that was
 * disposed, or for filters that changed since, changes nothing. The host's order is kept: only a row that is new, or whose
 * date changed, is placed by the same rule the host uses. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('./renderer-team-avatars'));
    return;
  }
  root.rendererTeamTicketsData = factory(root.stringUtils, root.rendererTeamAvatars);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (strings, avatars) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { escapeHtml } = strings;
  const tag = () => globalThis.jennyI18n?.tag?.() || undefined;
  const inv = () => globalThis.inventory || {};

  const STATES = Object.freeze(['todo', 'doing', 'review', 'done', 'wont']);
  const LIST_ORDER = Object.freeze(['doing', 'review', 'todo', 'done', 'wont']);
  const CLOSED = Object.freeze(['done', 'wont']);
  const OPEN_PAGES = 10;
  const WRITERS = Object.freeze(['writer', 'admin', 'owner']);
  const STATE_WORDS = Object.freeze({
    todo: () => jt('team.tickets.state.todo', 'To do'),
    doing: () => jt('team.tickets.state.doing', 'Doing'),
    review: () => jt('team.tickets.state.review', 'In review'),
    done: () => jt('team.tickets.state.done', 'Done'),
    wont: () => jt('team.tickets.state.wont', 'Won’t do'),
  });
  const stateWord = (state) => (Object.hasOwn(STATE_WORDS, state) ? STATE_WORDS[state]() : '');
  const isClosed = (state) => CLOSED.includes(state);

  // ---------------------------------------------------------------- who may, and why not

  function availability(state) {
    if (!state || !state.projects) return 'unknown';
    if (state.tickets === true) return 'on';
    return state.tickets === false ? 'off' : 'old';
  }
  function whyNot(kind) {
    if (kind === 'off') return jt('team.tickets.turnedOff', 'Tickets are turned off on this host.');
    return kind === 'old' ? jt('team.tickets.oldHost', 'This team’s host needs a newer Jenny for tickets.') : '';
  }
  const canWrite = (projectRole, teamRole) => teamRole !== 'read_only' && WRITERS.includes(projectRole);
  const offlineWhy = () => jt('team.tickets.offline', 'Available when the team is online.');
  const readerWhy = () => jt('team.tickets.readerReason', 'Only writers can change a ticket. You can comment.');

  // Host text and names go to the page only through the sanitizer (row 263); `selectedcontent` is the select primitive's.
  function paint(el, html) { strings.setSanitizedHtml(el, html, { config: { ADD_TAGS: ['selectedcontent'], ADD_ATTR: ['target'] } }); }

  // ---------------------------------------------------------------- due, holder

  const dayNumber = (year, month, day) => Math.round(Date.UTC(year, month - 1, day) / 86400000);

  // A plain date as words, the local calendar day.
  function dateText(value, now = new Date()) {
    const [year, month, day] = String(value).split('-').map(Number);
    return new Date(year, month - 1, day).toLocaleDateString(tag(), { day: 'numeric', month: 'short', ...(year === now.getFullYear() ? {} : { year: 'numeric' }) });
  }

  // The words for a plain date, from the local calendar day (the date is never read as UTC). `soon` is drawn stronger.
  function dueInfo(due, state, now = new Date()) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(due || ''));
    if (!match || isClosed(state)) return { text: '', soon: false };
    const [year, month, day] = match.slice(1).map(Number);
    const days = dayNumber(year, month, day) - dayNumber(now.getFullYear(), now.getMonth() + 1, now.getDate());
    if (days < 0) return { text: jt('team.tickets.due.overdue', 'Overdue'), soon: true };
    if (days === 0) return { text: jt('team.tickets.due.today', 'Today'), soon: true };
    if (days === 1) return { text: jt('team.tickets.due.tomorrow', 'Tomorrow'), soon: true };
    return { text: days <= 6 ? new Date(year, month - 1, day).toLocaleDateString(tag(), { weekday: 'long' }) : dateText(due, now), soon: false };
  }

  // A holder who is no longer a writer counts as nobody, and is still named.
  const holderOf = (row) => (row.holder_left ? null : row.assignee || null);
  function holderName(row, ctx) {
    if (!row.assignee) return '';
    const name = ctx.nameOf(row.assignee);
    return row.holder_left ? jt('team.tickets.left', '{name} (left)', { name }) : name;
  }

  const link = (act, label, dataset = {}) => inv().actionButton({ label, plain: true, className: 'tk-link', dataset: { 'tk-act': act, ...dataset } });
  const skeleton = () => '<div class="skeleton-stack" aria-busy="true">' + '<span class="skeleton skeleton--row"></span>'.repeat(3) + '</div>';
  const conflictWords = () => jt('team.tickets.conflict', 'Someone changed this ticket just now. Here is the latest.');

  // ---------------------------------------------------------------- filters and order

  function passes(row, filters) {
    const { who = '', label = '', find = '' } = filters || {};
    if (who && (who === 'none' ? holderOf(row) !== null : holderOf(row) !== who)) return false;
    if (label && row.label !== label) return false;
    const words = find.trim().toLowerCase();
    return !words || String(row.title || '').toLowerCase().includes(words) || '#' + row.number === words || String(row.number) === words;
  }
  function compareOpen(a, b) {
    if ((a.due || '') !== (b.due || '')) {
      if (!a.due) return 1;
      if (!b.due) return -1;
      return a.due < b.due ? -1 : 1;
    }
    return b.number - a.number;
  }
  const compareClosed = (a, b) => String(b.closed_at || '').localeCompare(String(a.closed_at || '')) || b.number - a.number;
  function insert(list, row, compare) {
    const at = list.findIndex((other) => compare(row, other) < 0);
    list.splice(at < 0 ? list.length : at, 0, row);
  }

  // ---------------------------------------------------------------- one row

  // A person's small tile, with the name as its tooltip.
  function miniHtml(memberId, name, ctx) {
    const look = typeof ctx.avatarOf === 'function' ? ctx.avatarOf(memberId) : null;
    return '<span class="tk-who" title="' + escapeHtml(name) + '">' + avatars.miniAvatarHtml({ display_name: name, ...(look ? { avatar_icon: look.icon, avatar_color: look.color } : {}) }) + '</span>';
  }
  const dueHtml = (row) => {
    const due = dueInfo(row.due, row.state);
    return '<span class="tk-due"' + (due.soon ? ' data-soon="true"' : '') + '>' + escapeHtml(due.text) + '</span>';
  };

  // What a row or a card says to a screen reader.
  const rowLabel = (row, who) => jt('team.tickets.rowLabel', 'Ticket {number}, {title}, {state}, {who}', { number: row.number, title: row.title, state: stateWord(row.state),
    who: who || jt('team.tickets.nobodyHasIt', 'nobody has it') });

  // A board card: the title, then the number, the label, the date and who has it.
  function cardHtml(row, ctx) {
    const who = holderName(row, ctx);
    return inv().actionButton({ plain: true, className: 'tk-card', title: row.title, ariaLabel: rowLabel(row, who), dataset: { 'tk-act': 'open', n: String(row.number) },
      trustedHtml: '<span class="tk-card__title" dir="auto">' + escapeHtml(row.title) + '</span><span class="tk-card__foot"><span class="tk-num">#' + escapeHtml(row.number) + '</span>'
        + (row.label ? '<span class="tk-due">' + escapeHtml(row.label) + '</span>' : '') + dueHtml(row) + (who ? miniHtml(row.assignee, who, ctx) : '') + '</span>' });
  }

  // A list row. `mine`: the project's name in place of the label, and no tile (they are the reader's own).
  function rowHtml(row, { ctx, mine = false, projectName = '' }) {
    const who = holderName(row, ctx);
    const fresh = row.news ? jt('team.tickets.news', 'news') : '';
    const note = mine ? [fresh, projectName].filter(Boolean).join(' · ') : row.label || '';
    const nobody = jt('team.tickets.nobodyHasThis', 'Nobody has this');
    const tile = who ? miniHtml(row.assignee, who, ctx) : '<span class="tk-nobody" title="' + escapeHtml(nobody) + '"></span>';
    return inv().actionButton({
      plain: true, className: 'team-row team-row--link tk-row', title: row.title, ariaLabel: rowLabel(row, who),
      dataset: { 'tk-act': 'open', n: String(row.number), ...(row.project_id ? { project: row.project_id } : {}) },
      attrs: { 'data-closed': isClosed(row.state) ? 'true' : null, 'data-unread': row.news ? 'true' : null },
      trustedHtml: '<span class="tk-num">#' + escapeHtml(row.number) + '</span><span class="team-row__name" dir="auto">' + escapeHtml(row.title) + '</span>'
        + '<span class="team-row__note">' + escapeHtml(note) + '</span>' + dueHtml(row) + (mine ? '' : tile),
    });
  }

  // ---------------------------------------------------------------- the ticket on screen (the notice rule)

  let shown = null; // { owner, teamId, projectId, number }
  function setOnScreen(owner, at) {
    if (at) shown = { owner, ...at };
    else if (shown && shown.owner === owner) shown = null;
  }
  const isOnScreen = (teamId, projectId, number) => Boolean(shown && shown.teamId === teamId && shown.projectId === projectId && shown.number === number);

  // ---------------------------------------------------------------- the holder

  const group = () => ({ rows: [], loaded: false, loading: false, error: null, turn: 0, next: null, key: '', counts: null });

  function createHolder({ call, teamId, projectId, onChange }) {
    const ids = { team_id: teamId, project_id: projectId };
    const s = {
      disposed: false, open: group(), done: group(), wont: group(), counts: null, labels: [], filters: { who: '', label: '', find: '' },
      tickets: new Map(), states: new Map(), errors: new Map(), gone: new Set(), reading: new Set(), again: new Set(), during: new Map(),
      pending: new Map(), watched: 0, members: null, membersReading: false, // pending: number -> the change that asked for a read;
      // during: number -> { row, change } heard while the open list is being read, row null when it is gone
    };
    const groups = () => [s.open, s.done, s.wont];
    const tell = (what) => { if (!s.disposed) onChange(what); };
    const filterKey = () => JSON.stringify([s.filters.who, s.filters.label, s.filters.find.trim()]);
    const filtered = () => Boolean(s.filters.who || s.filters.label || s.filters.find.trim());
    const params = () => {
      const find = s.filters.find.trim();
      return { ...(s.filters.who ? { who: s.filters.who } : {}), ...(s.filters.label ? { label: s.filters.label } : {}), ...(find ? { find } : {}) };
    };
    const findRow = (number) => { for (const g of groups()) { const row = g.rows.find((one) => one.number === number); if (row) return row; } return null; };
    const revOf = (number) => Math.max((findRow(number) || {}).rev || 0, (s.tickets.get(number) || {}).rev || 0);

    // Counts move with a row's state when the state before is known; a new or restored ticket adds one.
    function count(row, change) {
      const before = s.states.get(row.number);
      s.states.set(row.number, row.state);
      if (!s.counts) return;
      if (before && before !== row.state) { s.counts[before] = Math.max(0, s.counts[before] - 1); s.counts[row.state] += 1; }
      else if (!before && (change === 'created' || change === 'restored')) s.counts[row.state] += 1;
    }

    function place(row, change) {
      count(row, change);
      if (row.label && !s.labels.includes(row.label)) s.labels = [...s.labels, row.label];
      const target = isClosed(row.state) ? s[row.state] : s.open;
      for (const g of groups()) {
        const at = g.rows.findIndex((one) => one.number === row.number);
        if (at < 0) continue;
        const held = g.rows[at];
        const next = { ...held, ...row };
        if (g === target && (g === s.open ? (held.due || '') === (next.due || '') : held.closed_at === next.closed_at)) { g.rows[at] = next; return; }
        g.rows.splice(at, 1);
      }
      if (!target.loaded || (target !== s.open && !passes(row, s.filters))) return;
      insert(target.rows, row, target === s.open ? compareOpen : compareClosed);
    }

    // A row or a whole ticket from any answer: never over a newer revision.
    function apply(row, change) {
      if (s.disposed || !row || !Number.isSafeInteger(row.number) || row.rev < revOf(row.number)) return false;
      const held = s.tickets.get(row.number);
      if (Array.isArray(row.activity)) {
        // The newest page replaces what it covers; older entries already shown stay.
        const first = row.activity.length ? row.activity[0].seq : Infinity;
        const older = held ? held.activity.filter((entry) => entry.seq < first) : [];
        s.tickets.set(row.number, older.length ? { ...row, activity: older.concat(row.activity), more: held.more } : row);
      } else if (held) s.tickets.set(row.number, { ...held, ...row });
      s.gone.delete(row.number);
      s.errors.delete(row.number);
      if (s.open.loading) s.during.set(row.number, { row, change: s.during.get(row.number)?.change || change });
      place(row, change);
      return true;
    }

    function remove(number) {
      if (s.open.loading) s.during.set(number, { row: null });
      const before = s.states.get(number);
      if (before && s.counts) s.counts[before] = Math.max(0, s.counts[before] - 1);
      s.states.delete(number);
      s.tickets.delete(number);
      for (const g of groups()) g.rows = g.rows.filter((row) => row.number !== number);
    }

    async function readOpen() {
      const g = s.open;
      const turn = ++g.turn;
      g.loading = true;
      g.error = null;
      s.during.clear();
      tell('list');
      let rows = [];
      let cursor = null;
      let first = null;
      for (let page = 0; page < OPEN_PAGES; page += 1) {
        const answer = await call('ticketsList', { ...ids, group: 'open', ...(cursor ? { cursor } : {}) });
        if (s.disposed || turn !== g.turn) return;
        if (!answer.ok) { g.loading = false; g.error = answer.error; tell('list'); return; }
        first = first || answer;
        rows = rows.concat(answer.tickets || []);
        cursor = answer.next;
        if (!cursor) break;
      }
      g.rows = rows;
      g.loading = false;
      g.loaded = true;
      s.counts = { todo: 0, doing: 0, review: 0, done: 0, wont: 0, ...first.counts };
      s.labels = first.labels || [];
      for (const number of s.during.keys()) s.states.delete(number); // as the pages have it, not as the change left it
      for (const row of rows) s.states.set(row.number, row.state);
      // What a change read while the pages were on their way is newer than them.
      for (const [number, { row, change }] of s.during) { if (!row) remove(number); else if (row.rev >= revOf(number)) place(row, change); }
      s.during.clear();
      tell('list');
    }

    async function readClosed(name, { more = false } = {}) {
      const g = s[name];
      const key = filterKey();
      if (g.loading && g.key === key) return;
      const cursor = more && g.key === key ? g.next : null;
      const turn = ++g.turn;
      if (g.key !== key) { g.rows = []; g.loaded = false; g.next = null; g.counts = null; }
      g.key = key;
      g.loading = true;
      g.error = null;
      tell('list');
      const answer = await call('ticketsList', { ...ids, group: name, ...params(), ...(cursor ? { cursor } : {}) });
      if (s.disposed || turn !== g.turn) return;
      g.loading = false;
      if (key !== filterKey()) { tell('list'); return; } // the filter moved on: whoever draws asks again
      if (!answer.ok) { g.error = answer.error; tell('list'); return; }
      g.rows = cursor ? g.rows.concat(answer.tickets || []) : answer.tickets || [];
      g.loaded = true;
      g.next = answer.next;
      g.counts = answer.counts || null;
      if (!filtered() && answer.counts) s.counts = { ...answer.counts };
      if (answer.labels) s.labels = answer.labels;
      for (const row of g.rows) s.states.set(row.number, row.state);
      tell('list');
    }

    async function readTicket(number) {
      if (s.disposed) return;
      if (s.reading.has(number)) { s.again.add(number); return; }
      s.reading.add(number);
      const answer = await call('ticketGet', { ...ids, number });
      if (s.disposed) return;
      s.reading.delete(number);
      if (answer.ok) apply(answer.ticket, s.states.has(number) ? '' : s.pending.get(number));
      else if (answer.error && answer.error.reason === 'team_ticket_not_found') { remove(number); s.gone.add(number); }
      else s.errors.set(number, answer.error);
      s.pending.delete(number);
      tell('ticket');
      if (s.again.delete(number)) void readTicket(number);
    }

    // A `tickets` change of this project: that one ticket is read again when it is held, on screen, or newly open.
    function hear(change) {
      const number = change.number;
      // `news` is My tickets' and the notice's: the same change also arrives as `tickets_changed`.
      if (s.disposed || change.news || change.project_id !== projectId || !Number.isSafeInteger(number) || number <= 0) return;
      const held = revOf(number);
      const read = s.tickets.get(number)?.rev ?? held; // the echo of a change made here is held already
      if (read && Number.isSafeInteger(change.rev) && change.rev <= read) return;
      const arrives = s.open.loading || (s.open.loaded && ['created', 'restored', 'moved'].includes(change.change));
      if (!held && s.watched !== number && !arrives) return;
      s.pending.set(number, change.change);
      void readTicket(number);
    }

    async function send(method, number, extra = {}) {
      const answer = await call(method, { ...ids, number, ...extra });
      if (!s.disposed && answer.ok && answer.ticket) { apply(answer.ticket); tell('ticket'); }
      return answer;
    }

    // The labels in use, for a ticket shown without its list. Every page of a list carries them; this one has next to no rows.
    async function readLabels() {
      if (s.open.loaded || s.open.loading) return;
      const answer = await call('ticketsList', { ...ids, group: 'wont', who: 'none' });
      if (s.disposed || !answer.ok || !answer.labels || s.open.loaded) return;
      s.labels = answer.labels;
      tell('ticket');
    }

    function readMembers() {
      if (s.members || s.membersReading || s.disposed) return;
      s.membersReading = true;
      void call('projectMembers', ids).then((answer) => {
        s.membersReading = false;
        if (s.disposed || !answer.ok) return;
        s.members = answer.members || [];
        tell('members');
      });
    }

    return {
      teamId,
      projectId,
      readOpen,
      readClosed,
      readTicket,
      readMembers,
      readLabels,
      hear,
      send,
      apply(row, change) { if (apply(row, change)) tell('ticket'); },
      remove(number) { remove(number); tell('list'); },
      // The open ticket: read afresh each time it is opened; 0 when none is.
      watch(number) { s.watched = number; if (number) { s.gone.delete(number); void readTicket(number); } },
      // A change of one row the caller made itself (a dragged card, a seen mark), put back by another call.
      patch(number, fields) {
        const row = findRow(number);
        if (row) place({ ...row, ...fields });
        const ticket = s.tickets.get(number);
        if (ticket) s.tickets.set(number, { ...ticket, ...fields });
        tell('list');
      },
      prepend(number, entries, more) {
        const ticket = s.tickets.get(number);
        if (ticket) { s.tickets.set(number, { ...ticket, activity: entries.concat(ticket.activity), more }); tell('ticket'); }
      },
      setFilters(patch) { Object.assign(s.filters, patch); },
      filters: () => ({ ...s.filters }),
      filtered,
      passes: (row) => passes(row, s.filters),
      open: () => s.open,
      closed: (name) => ({ ...s[name], fresh: s[name].loaded && s[name].key === filterKey(), stale: s[name].key !== filterKey() }),
      counts: () => s.counts,
      labels: () => s.labels,
      members: () => s.members,
      row: findRow,
      ticket: (number) => s.tickets.get(number) || null,
      isGone: (number) => s.gone.has(number),
      errorOf: (number) => s.errors.get(number) || null,
      dispose() { s.disposed = true; },
    };
  }

  return { STATES, LIST_ORDER, CLOSED, stateWord, isClosed, availability, whyNot, canWrite, offlineWhy, readerWhy, paint, dueInfo, dateText, holderName,
    link, skeleton, conflictWords, rowHtml, cardHtml, setOnScreen, isOnScreen, createHolder };
});
