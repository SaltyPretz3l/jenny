/* A ticket in the conversations it belongs to (row 272, slices S3 and S4): the chips under the messages tickets were made from, "Make a
 * ticket…" in a message's menu, the ticket in a Project Chat's head, and Jenny's drafts under her reply (renderer-team-ticket-suggest.js).
 *
 * Nothing is written on a message: what is drawn comes from one read of the conversation, `ticketSources`, which answers only tickets
 * this member may read. The read is shared by everything that shows that conversation (a channel and its thread column), made when the
 * host has tickets on, and again after a push that could change it, at most once a second. A direct conversation is never read and gives
 * a ticket no link back.
 *
 * `createConversation({ root, teamId, where, ... })` is one view's part: `partFor(id, text, jenny)` -> { html, sig } under a row,
 * `menuItem(...)` and `ticket()` (a chat's own). It handles its own clicks. `wasRead(id)`: that reply of Jenny's was given the project's
 * tickets, for the line under it. Titles and Jenny's words are untrusted: escaped. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/string-utils'), require('./renderer-team-tickets-data'), require('./renderer-team-ticket-form'), require('./renderer-team-ticket-suggest'), require('./renderer-team-decision-save'));
    return;
  }
  root.rendererTeamTicketLinks = factory(root.stringUtils, root.rendererTeamTicketsData, root.rendererTeamTicketForm, root.rendererTeamTicketSuggest, root.rendererTeamDecisionSave);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (strings, data, formModule, suggest, decisionModule) {
  'use strict';

  const jt = (globalThis.jennyI18n && globalThis.jennyI18n.t) || globalThis.jennyI18nFallback || function (k, d, p) { return p ? String(d).replace(/\{(\w+)\}/g, function (m, n) { return Object.prototype.hasOwnProperty.call(p, n) ? String(p[n]) : m; }) : d; };
  const { escapeHtml } = strings;
  const inv = () => globalThis.inventory || {};
  const READ_GAP_MS = 1000;
  const TITLE_MAX = 120;
  const TEXT_MAX = 8000;
  const TITLES_MAX = 500;
  const QUIET = Object.freeze(['assigned', 'commented']); // changes that alter nothing drawn here
  const NONE = Object.freeze({ html: '', sig: '' });

  // The project store (resolved when used).
  function projectStore() {
    try { return (globalThis.rendererTeamProjectStore || (typeof require === 'function' ? require('./renderer-team-project-store') : null)).getProjectStore(); } catch (_error) { return null; }
  }
  const on = (teamId) => data.availability(projectStore()?.team(teamId)) === 'on';

  // ---------------------------------------------------------------- the link and its title

  const titles = new Map(); // `team|project|number` -> the title last read, for a link's chip
  let titlesRead = 0; // counts the titles that changed, so a drawn message with a link is drawn again
  const titleKey = (teamId, projectId, number) => teamId + '|' + projectId + '|' + number;
  function remember(teamId, ticket) {
    const key = titleKey(teamId, ticket.project_id, ticket.number);
    if (titles.get(key) !== ticket.title) titlesRead += 1;
    titles.delete(key);
    titles.set(key, ticket.title);
    if (titles.size > TITLES_MAX) titles.delete(titles.keys().next().value);
  }
  const titleOf = (teamId, projectId, number) => titles.get(titleKey(teamId, projectId, number)) || '';
  const tokenFor = (teamId, projectId, number) => 'jenny-team:' + teamId + '/ticket/' + projectId + '/' + number;

  // ---------------------------------------------------------------- one read per conversation

  const shared = new Map(); // `team|conversation` -> entry
  let off = null;
  const empty = () => ({ made: new Map(), drafts: new Map(), read: new Set(), ticket: null });
  const push = (map, key, value) => { if (map.has(key)) map.get(key).push(value); else map.set(key, [value]); };

  function read(entry) {
    if (entry.loading) { entry.again = true; return; }
    entry.loading = true;
    entry.stale = false;
    entry.last = Date.now();
    void projectStore().call('ticketSources', { team_id: entry.teamId, ...entry.where }).then((answer) => {
      if (shared.get(entry.key) !== entry) return;
      entry.loading = false;
      const said = answer.ok ? JSON.stringify(answer) : '';
      if (answer.ok && said !== entry.said) { // the same answer again draws nothing
        entry.said = said;
        const next = empty();
        for (const ticket of answer.tickets || []) { push(next.made, ticket.message_id, ticket); remember(entry.teamId, ticket); }
        for (const draft of answer.drafts || []) push(next.drafts, draft.message_id, draft);
        next.read = new Set(answer.read || []);
        next.ticket = answer.ticket || null;
        if (next.ticket) remember(entry.teamId, next.ticket);
        entry.data = next;
        entry.version += 1;
        for (const fn of [...entry.users]) fn();
      }
      if (!answer.ok) entry.stale = true;
      if (entry.again) { entry.again = false; later(entry); }
    });
  }
  function later(entry) {
    if (!on(entry.teamId)) return;
    if (entry.loading) { entry.again = true; return; }
    if (entry.timer !== null) return;
    entry.timer = setTimeout(() => { entry.timer = null; if (shared.get(entry.key) === entry) read(entry); }, Math.max(0, entry.last + READ_GAP_MS - Date.now()));
  }
  function hear(change) {
    if (!change) return;
    for (const entry of [...shared.values()]) {
      if (entry.teamId !== change.team_id) continue;
      if (change.type === 'projects' && entry.stale) later(entry);
      else if (change.type === 'tickets' && !change.news && !QUIET.includes(change.change)) later(entry);
    }
  }
  function acquire(teamId, where, fn) {
    const store = projectStore();
    if (!store || typeof store.subscribe !== 'function') return null;
    const key = teamId + '|' + (where.channel_id || where.session_id);
    let entry = shared.get(key);
    if (!entry) {
      entry = { key, teamId, where, users: new Set(), data: empty(), version: 0, said: '', loading: false, again: false, stale: true, timer: null, last: -Infinity };
      shared.set(key, entry);
      if (!off) off = store.subscribe(hear);
      later(entry);
    }
    entry.users.add(fn);
    return entry;
  }
  function release(entry, fn) {
    entry.users.delete(fn);
    if (entry.users.size) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    shared.delete(entry.key);
    if (!shared.size) { off?.(); off = null; }
  }

  // ---------------------------------------------------------------- one view of a conversation

  /**
   * where: { channel_id } or { session_id }, null for a direct conversation. project(): { id, name } of a conversation inside a project, else
   * null. ctx(): { me, online, canWrite (not read-only in the team), nameOf(id), textName(id) }. redraw(): draws the rows again. say(text): the
   * view's toast.
   */
  function createConversation({ root, teamId, where, project = () => null, ctx, errorText, redraw, say }) {
    let disposed = false;
    let busy = '';
    let refusal = null; // { id, text }: the last refusal, under that message
    let form = null;
    const changed = () => { if (!disposed) redraw(); };
    const entry = where ? acquire(teamId, where, changed) : null;
    const held = () => entry?.data || empty();
    const call = (method, payload) => projectStore().call(method, { team_id: teamId, ...payload });
    const projectOf = (projectId) => projectStore()?.project(teamId, projectId) || {};

    // Why this member may not change tickets of a project now, or ''.
    function whyNot(projectId) {
      const c = ctx();
      const off2 = data.whyNot(data.availability(projectStore()?.team(teamId)));
      if (off2) return off2;
      if (!c.online) return data.offlineWhy();
      return data.canWrite(projectOf(projectId).role, c.canWrite ? '' : 'read_only') ? '' : jt('team.tickets.makeReader', 'Only writers in the project can make a ticket.');
    }
    const writable = () => (projectStore()?.team(teamId)?.projects || []).filter((row) => data.canWrite(row.role, ctx().canWrite ? '' : 'read_only'));

    const openForm = (options) => {
      form = form || formModule.createForm({ doc: () => root.ownerDocument, call: (method, payload) => projectStore().call(method, payload), errorText });
      const c = ctx();
      form.openNew({ teamId, me: c.me, nameOf: c.nameOf, membersOf: (projectId) => call('projectMembers', { project_id: projectId }).then((answer) => (answer.ok ? answer.members : [])), ...options });
    };

    // ------------------------------------------------------------ Make a ticket

    // `source`: the message as the host names it, null in a direct conversation. `unsaved`: why the message has no id yet.
    function menuItem({ source, text, unsaved = '' }) {
      const own = project();
      let why = data.whyNot(data.availability(projectStore()?.team(teamId)));
      if (!why && own) why = whyNot(own.id);
      if (!why && !own) why = !ctx().online ? data.offlineWhy() : writable().length ? '' : jt('team.tickets.makeNowhere', 'You need a project you can write in to make a ticket.');
      return { value: 'make-ticket', label: jt('team.tickets.make', 'Make a ticket…'), ...(why || unsaved ? { disabled: true, description: why || unsaved } : {}), action: () => make(source, text) };
    }
    function make(source, text) {
      const own = project();
      const projects = own ? [own] : writable().map((row) => ({ id: row.id, name: row.name }));
      if (disposed || !projects.length) return;
      const plain = decisionModule.plainText(text, ctx().textName);
      const line = (plain.split('\n').find((one) => one.trim()) || '').replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
      const title = decisionModule.cut(line, TITLE_MAX);
      openForm({ projects, source, noLink: !source, prefill: { title, text: plain === title ? '' : decisionModule.cut(plain, TEXT_MAX) },
        onDone: (ticket, projectId, answer) => {
          if (disposed) return;
          say(source && answer.source_kept === false ? jt('team.tickets.madeNoLink', 'Made #{number}. Not everyone in the project can read this conversation, so it has no link back.', { number: ticket.number })
            : jt('team.tickets.made', 'Made #{number}', { number: ticket.number }));
          if (entry) later(entry);
        } });
    }

    // ------------------------------------------------------------ under a row

    const ticketWord = (number) => jt('team.tickets.chip', 'Ticket #{number}', { number });
    const chipHtml = (ticket) => inv().actionButton({ plain: true, className: 'team-ref', title: ticketWord(ticket.number) + ': ' + ticket.title, dataset: { 'tkl-act': 'open', project: ticket.project_id, n: String(ticket.number) },
      trustedHtml: '<span class="team-ref__kind">' + escapeHtml(ticketWord(ticket.number)) + '</span><span class="team-ref__name" dir="auto">' + escapeHtml(ticket.title) + '</span>' });

    // `ids`: the message ids the row stands for (a turn has several). `text`: the reply's words, read for its block when `jenny`.
    function partFor(ids, text = '', jenny = false) {
      if (entry && !ctx().online) entry.stale = true; // read again when the team is back
      const now = held();
      const made = ids.flatMap((id) => now.made.get(id) || []);
      const drafts = jenny ? ids.flatMap((id) => now.drafts.get(id) || []) : [];
      const block = jenny ? suggest.blockOf(text) : null;
      if (!made.length && !drafts.length && !block) return NONE;
      const line = block && !drafts.length && !made.length ? '<p class="tk-block-line">' + escapeHtml(suggest.blockLine(block))
        + (block.state && now.ticket ? ' · ' + inv().actionButton({ label: ticketWord(now.ticket.number), plain: true, className: 'tk-link', dataset: { 'tkl-act': 'open', project: now.ticket.project_id, n: String(now.ticket.number) } }) : '') + '</p>' : '';
      const html = line + (made.length ? '<div class="team-refs">' + made.map(chipHtml).join('') + '</div>' : '')
        + suggest.draftsHtml(drafts, { why: (draft) => whyNot(draft.project_id), busy: Boolean(busy), note: refusal && drafts.some((draft) => draft.id === refusal.id) ? refusal.text : '' });
      return { html, sig: html };
    }

    // ------------------------------------------------------------ Jenny's drafts

    const draftById = (id) => { for (const list of held().drafts.values()) { const found = list.find((one) => one.id === id); if (found) return found; } return null; };
    const decide = (draft, decision, extra = {}) => call('ticketSuggestion', { project_id: draft.project_id, id: draft.id, decision, ...extra });

    function addDraft(draft) {
      if (whyNot(draft.project_id) || busy) return;
      openForm({ projects: [{ id: draft.project_id, name: projectOf(draft.project_id).name || jt('team.projects.unnamed', 'A project') }], prefill: { title: draft.title, text: draft.text },
        create: ({ title, text, assignee }) => decide(draft, 'accept', { title, text, ...(assignee ? { assignee } : {}) }),
        onDone: (ticket) => { if (!disposed) { say(jt('team.tickets.made', 'Made #{number}', { number: ticket.number })); later(entry); } } });
    }
    // One answer after another: each is a change of its own, and the first refusal stops the rest.
    async function decideAll(drafts, decision) {
      if (busy || !drafts.length || whyNot(drafts[0].project_id)) return;
      busy = drafts[0].id;
      refusal = null;
      redraw();
      for (const draft of drafts) {
        const answer = await decide(draft, decision);
        if (disposed) return;
        if (!answer.ok) { refusal = { id: draft.id, text: errorText(answer.error) }; break; }
      }
      busy = '';
      later(entry);
      redraw();
    }

    function onClick(event) {
      const target = event.target?.closest?.('[data-tkl-act]');
      if (!target || target.disabled || !root.contains(target)) return;
      const { tklAct: act, project: projectId, n, draft: id } = target.dataset;
      if (act === 'open') { globalThis.rendererTeamNotify?.request({ kind: 'ticket', teamId, projectId, number: Number(n) }); return; }
      if (act === 'draft') { const draft = draftById(id); if (draft) addDraft(draft); return; }
      const group = [...target.closest('.tk-drafts').querySelectorAll('[data-tkl-act="draft"]')].map((el) => draftById(el.dataset.draft)).filter(Boolean);
      if (act === 'drafts-none') void decideAll(group, 'dismiss');
      else if (act === 'drafts-all') void decideAll(group, 'accept');
    }
    root.addEventListener('click', onClick);

    return {
      menuItem, partFor,
      version: () => (entry ? entry.version : 0) + (busy ? ':busy' : '') + (refusal ? ':' + refusal.id : ''),
      ticket: () => held().ticket,
      // The ticket this chat is about, for its head: "#14 · Doing".
      headHtml() {
        const ticket = held().ticket;
        if (!ticket) return '';
        const label = jt('team.tickets.openTicket', 'Open ticket #{number}, {title}', { number: ticket.number, title: ticket.title });
        return inv().actionButton({ plain: true, className: 'team-head__project-link tk-headlink', ariaLabel: label, title: label, dataset: { 'tkl-act': 'open', project: ticket.project_id, n: String(ticket.number) },
          trustedHtml: '<span>#' + escapeHtml(ticket.number) + ' · ' + escapeHtml(data.stateWord(ticket.state)) + '</span>' });
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        root.removeEventListener('click', onClick);
        if (entry) release(entry, changed);
        form?.dispose();
      },
    };
  }

  const wasRead = (messageId) => [...shared.values()].some((entry) => entry.data.read.has(messageId));

  return { createConversation, wasRead, remember, titleOf, titlesVersion: () => titlesRead, tokenFor, resources: () => ({ conversations: shared.size, subscribed: Boolean(off) }) };
});
