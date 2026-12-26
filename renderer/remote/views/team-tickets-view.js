'use strict';

// A team's tickets on a phone with Full control (row 277, G22): with only a team, what is this person's to do; with a
// project, its list by group and words, and a new one. The PC pages and sorts; a ticket opens on its own screen.
const {
  el, clear, button, field, rowButton, fromHtml, setText,
} = require('../remote-dom');
const { icon } = require('../remote-icons');
const {
  card, cardRow, statusLine, quiet, roundButton, subhead,
} = require('../remote-places');
const { skeleton } = require('../remote-skeleton');
const segmentedControl = require('../../inventory/segmented-control');
const { createOnce, runProblem } = require('./run-parts');
const { retryButton } = require('./files-parts');
const { ticketWords, stateWord, dayText, readerReason, openTicketEditor } = require('./team-ticket-sheets');
const { phoneDay } = require('./calendar-editor');

const FIND_WAIT_MS = 300;
const FIND_MAX = 120;
const OPEN_ORDER = Object.freeze(['doing', 'review', 'todo']);

const isOpen = (ticket) => OPEN_ORDER.includes(ticket.state);

// The facts that are there, in one line.
function factsOf(ticket, jt) {
  let due = '';
  if (ticket.due) {
    const params = { date: dayText(ticket.due) };
    due = isOpen(ticket) && ticket.due < phoneDay() ? jt('remote.pwa.tickets.late', 'Due {date}, late', params) : jt('remote.pwa.tickets.due', 'Due {date}', params);
  }
  let comments = '';
  if (ticket.comments === 1) comments = jt('remote.pwa.tickets.oneComment', '1 comment');
  else if (ticket.comments) comments = jt('remote.pwa.tickets.comments', '{count} comments', { count: ticket.comments });
  return [ticket.assignee_name, ticket.label, due, comments].filter(Boolean).join(' · ');
}

function ticketRow(doc, jt, ticket, onOpen) {
  const row = rowButton(doc, {
    title: `#${ticket.number} ${ticket.title}`,
    fact: factsOf(ticket, jt),
    tone: ticket.news ? 'news' : '',
    data: { key: `ticket:${ticket.project_id}:${ticket.number}` },
  });
  row.classList.add('rp-ticket');
  const dot = row.querySelector('.rp-dot');
  dot?.setAttribute('role', 'img');
  dot?.setAttribute('aria-label', jt('remote.pwa.tickets.news', 'News'));
  row.addEventListener('click', onOpen);
  return row;
}

const loading = (doc, jt) => skeleton(doc, 'rows', jt('remote.pwa.chats.loading', 'Loading…'));
const pageTitle = (jt) => jt('remote.pwa.tickets.title', 'Tickets');

// Why a list could not be read, and a way to ask again.
function problem(doc, jt, error, onRetry) {
  const retry = retryButton(doc, 'retry-tickets', jt, onRetry);
  retry.setAttribute('data-key', 'retry-tickets');
  return [quiet(doc, runProblem(error, jt, ticketWords(jt))), retry];
}

function createMine({
  state, transport, nav, jt,
}) {
  let page = null;
  let doc = null;
  let given = {};

  const teamWritable = () => (state.get().teams || []).find((row) => row.team_id === given.team_id)?.can_write !== false;
  // Where Back from what is opened here comes to, at the same place.
  const here = () => ({ route: 'team-tickets', params: { ...given, top: page.scrollTop } });

  function draw(mine, projects) {
    const writable = (id) => teamWritable() && projects.find((row) => row.project_id === id)?.role !== 'reader';
    const groups = new Map();
    // Open ones first, so the projects with something left to do lead.
    for (const ticket of [...mine.tickets].sort((left, right) => isOpen(right) - isOpen(left))) {
      if (!groups.has(ticket.project_id)) groups.set(ticket.project_id, []);
      groups.get(ticket.project_id).push(ticket);
    }
    const nodes = mine.partial ? [quiet(doc, jt('remote.pwa.tickets.partial', 'Some projects did not answer.'))] : [];
    for (const [projectId, tickets] of groups) {
      const name = tickets[0].project_name || jt('remote.pwa.tickets.project', 'Project');
      nodes.push(subhead(doc, name), ...tickets.map((ticket) => ticketRow(doc, jt, ticket, () => nav.go('team-ticket', {
        team_id: given.team_id, project_id: projectId, number: ticket.number, name, can_write: writable(projectId), backTo: here(),
      }))));
    }
    if (!mine.tickets.length) nodes.push(quiet(doc, jt('remote.pwa.tickets.mineEmpty', 'Tickets that are yours to do show here.')));
    if (projects.length) {
      nodes.push(subhead(doc, jt('remote.pwa.tickets.inProject', 'In a project')), card(doc, projects.map((project) => {
        const row = cardRow(doc, { iconName: 'folder', label: project.name, data: { key: `project:${project.project_id}` } });
        row.addEventListener('click', () => nav.go('team-tickets', {
          team_id: given.team_id, project_id: project.project_id, name: project.name, can_write: writable(project.project_id), backTo: here(),
        }));
        return row;
      })));
    }
    clear(page);
    page.append(...nodes);
    if (given.top) page.scrollTop = given.top;
  }

  async function read() {
    const mine = page;
    clear(mine);
    mine.append(loading(doc, jt));
    try {
      const params = { team_id: given.team_id };
      const [tickets, view] = await Promise.all([transport.command('team.tickets.mine', params), transport.command('team.projects.list', params)]);
      if (page === mine) draw(tickets, view.projects);
    } catch (error) {
      if (page !== mine) return;
      clear(mine);
      mine.append(...problem(doc, jt, error, () => { void read(); }));
    }
  }

  return {
    mount(container, params) {
      given = params;
      doc = container.ownerDocument;
      nav.setHeader({ title: pageTitle(jt) });
      page = el(doc, 'div', { className: 'rp-body rp-body--flush' });
      container.append(page);
      void read();
    },
    unmount() { page = null; },
  };
}

function createProjectTickets({
  transport, nav, jt, env = {},
}) {
  const setTimer = env.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = env.clearTimer || ((id) => clearTimeout(id));
  const once = createOnce();
  const words = ticketWords(jt);
  let host = null;
  let doc = null;
  let given = {};
  let page = null;
  let notice = null;
  let list = null;
  let tabs = null;
  let uninstall = null;
  let timer = null;
  let group = 'open';
  let find = '';
  // What the list shows: the last answer with every page of it, and the words and group it was asked with.
  let shown = null;
  // Moves on with every change of group or words, so an answer to an older question is dropped.
  let asked = 0;
  // What coming back has to show again: how many rows, and where the page stood.
  let back = { shown: 0, top: 0 };

  const ids = () => ({ team_id: given.team_id, project_id: given.project_id });
  const query = () => ({ ...ids(), group, ...(find.trim() ? { find: find.trim() } : {}) });

  function openTicket(number) {
    nav.go('team-ticket', {
      ...ids(),
      number,
      name: given.name,
      can_write: given.can_write !== false,
      backTo: { route: 'team-tickets', params: { ...given, group, find, shown: shown?.tickets.length || 0, top: page.scrollTop } },
    });
  }

  function emptyText() {
    if (shown.query.find) return jt('remote.pwa.tickets.noMatch', 'No tickets match.');
    if (shown.query.group === 'done') return jt('remote.pwa.tickets.doneEmpty', 'Finished tickets show here.');
    if (shown.query.group === 'wont') return jt('remote.pwa.tickets.wontEmpty', 'Tickets you decide not to do show here.');
    return jt('remote.pwa.tickets.openEmpty', 'Things to do in this project show here.');
  }

  function drawCounts({ open, done, wont }) {
    for (const [value, text] of [
      ['open', jt('remote.pwa.tickets.openCount', 'Open {count}', { count: open })],
      ['done', jt('remote.pwa.tickets.doneCount', 'Done {count}', { count: done })],
      ['wont', jt('remote.pwa.tickets.wontCount', 'Won’t do {count}', { count: wont })],
    ]) {
      const option = tabs.querySelector(`[data-value="${value}"]`);
      setText(option.querySelector('.inv-segmented-option-label'), text);
      option.setAttribute('data-label', text);
    }
  }

  function draw() {
    const rows = (tickets) => tickets.map((ticket) => ticketRow(doc, jt, ticket, () => openTicket(ticket.number)));
    drawCounts(shown.counts);
    const nodes = [];
    if (shown.query.group === 'open') {
      for (const state of OPEN_ORDER) {
        const mine = shown.tickets.filter((ticket) => ticket.state === state);
        if (mine.length) nodes.push(subhead(doc, stateWord(state, jt)), ...rows(mine));
      }
    } else nodes.push(...rows(shown.tickets));
    if (!shown.tickets.length) nodes.push(quiet(doc, emptyText()));
    if (shown.next) {
      const more = button(doc, {
        id: 'more-tickets', variant: 'ghost', className: 'rp-morebtn', label: jt('remote.pwa.tickets.more', 'Show more'), dataset: { key: 'more' },
      });
      more.addEventListener('click', () => { void showMore(more); });
      nodes.push(more);
    }
    clear(list);
    list.append(...nodes);
  }

  async function showMore(node) {
    const mine = asked;
    await once(`more:${mine}`, async () => {
      setText(notice, '');
      try {
        const answer = await transport.command('team.tickets.list', { ...shown.query, cursor: shown.next });
        if (mine !== asked) return;
        shown = { ...answer, query: shown.query, tickets: [...shown.tickets, ...answer.tickets] };
        draw();
      } catch (error) {
        if (mine === asked) setText(notice, runProblem(error, jt, words));
      }
    }, node);
  }

  async function read() {
    clearTimer(timer);
    asked += 1;
    const mine = asked;
    const wanted = query();
    setText(notice, '');
    try {
      let answer = await transport.command('team.tickets.list', wanted);
      let { tickets } = answer;
      // Back from a ticket: as many rows as there were, or the scroll place is not there.
      while (mine === asked && answer.next && tickets.length < back.shown) {
        answer = await transport.command('team.tickets.list', { ...wanted, cursor: answer.next });
        tickets = [...tickets, ...answer.tickets];
      }
      if (mine !== asked) return;
      shown = { ...answer, query: wanted, tickets };
      draw();
      if (back.top) page.scrollTop = back.top;
      back = { shown: 0, top: 0 };
    } catch (error) {
      if (mine !== asked) return;
      shown = null;
      clear(list);
      list.append(...problem(doc, jt, error, () => { void read(); }));
    }
  }

  function findBar() {
    const label = jt('remote.pwa.tickets.find', 'Find a ticket');
    const { root, control } = field(doc, {
      id: 'find-ticket', placeholder: label, ariaLabel: label, value: find, maxLength: FIND_MAX, dataset: { key: 'find' },
    });
    control.setAttribute('enterkeyhint', 'search');
    control.setAttribute('autocomplete', 'off');
    control.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) control.blur(); });
    control.addEventListener('input', () => {
      find = control.value;
      asked += 1;
      clearTimer(timer);
      timer = setTimer(() => { void read(); }, FIND_WAIT_MS);
    });
    return el(doc, 'div', { className: 'rp-search' }, [el(doc, 'div', { className: 'rp-search__field' }, [icon(doc, 'search', 'rp-ico--sm'), root])]);
  }

  function newTicket() {
    openTicketEditor(host, {
      jt,
      title: jt('remote.pwa.tickets.newTicket', 'New ticket'),
      members: () => transport.command('team.project.members', ids()),
      labels: () => shown?.labels || [],
      save: async (changes, line) => {
        setText(line, '');
        try {
          const { ticket } = await transport.command('team.ticket.create', { ...ids(), ...changes });
          if (page) openTicket(ticket.number);
          return true;
        } catch (error) {
          setText(line, runProblem(error, jt, words));
          return false;
        }
      },
    });
  }

  function mount(container, params) {
    host = container;
    given = params;
    doc = container.ownerDocument;
    group = params.group || 'open';
    find = params.find || '';
    back = { shown: params.shown || 0, top: params.top || 0 };
    const readOnly = params.can_write === false;
    const add = roundButton(doc, 'plus', jt('remote.pwa.tickets.newTicket', 'New ticket'), {
      id: 'new-ticket', key: 'new-ticket', disabled: readOnly, ...(readOnly ? { ariaDescription: readerReason(jt) } : {}),
    });
    add.addEventListener('click', newTicket);
    nav.setHeader({ title: pageTitle(jt), sub: params.name || '', trailing: add });
    notice = statusLine(doc);
    tabs = fromHtml(doc, segmentedControl({
      id: 'rp-tickets',
      ariaLabel: jt('remote.pwa.tickets.groups', 'Which tickets'),
      value: group,
      options: [
        { value: 'open', label: jt('remote.pwa.tickets.open', 'Open') },
        { value: 'done', label: stateWord('done', jt) },
        { value: 'wont', label: stateWord('wont', jt) },
      ],
    }));
    list = el(doc, 'div');
    list.append(loading(doc, jt));
    // The one line under the list is for a failed Show more, which is at the list's end.
    page = el(doc, 'div', { className: 'rp-body rp-body--flush' }, [
      el(doc, 'div', { className: 'rp-filetabs' }, [tabs]),
      findBar(),
      readOnly ? el(doc, 'p', { className: 'rp-note rp-note--block', text: readerReason(jt) }) : null,
      list,
      notice,
    ]);
    container.append(page);
    uninstall = segmentedControl.initSegmentedHandlers(page);
    page.addEventListener('inv-segmented-change', (event) => {
      group = event.detail.value;
      clear(list);
      list.append(loading(doc, jt));
      void read();
    });
    void read();
  }

  return {
    mount,
    unmount() {
      clearTimer(timer);
      asked += 1;
      uninstall?.();
      page = null;
    },
  };
}

function createTeamTicketsView(deps) {
  let inner = null;
  return Object.freeze({
    mount(container, params = {}) {
      inner = (params.project_id ? createProjectTickets : createMine)(deps);
      inner.mount(container, params);
    },
    unmount() { inner?.unmount(); },
  });
}

module.exports = { createTeamTicketsView };
