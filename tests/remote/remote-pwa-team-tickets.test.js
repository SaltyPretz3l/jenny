'use strict';

// Team tickets on the phone (row 277, G22): what is mine, a project's list, one ticket and its changes.
// new-test-file: two new screens with their own fake transport; no earlier test file covers them.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { jt } = require('../../renderer/remote/remote-i18n');
const { createTeamTicketsView } = require('../../renderer/remote/views/team-tickets-view');
const { createTeamTicketView } = require('../../renderer/remote/views/team-ticket-view');

const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const refusal = (reason, detail) => Object.assign(new Error(reason), { reason, detail });
const refuse = (reason, detail) => () => { throw refusal(reason, detail); };
const later = () => Promise.withResolvers();
const copy = (value) => JSON.parse(JSON.stringify(value));
const shortDay = (date) => date.toLocaleDateString(undefined, {
  day: 'numeric', month: 'short', ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
});
const FAR = new Date(2999, 2, 2);

const row = (over) => ({
  number: 7, project_id: 'project_a', title: 'Fix the gate', state: 'todo', assignee: '', assignee_name: '', label: '', due: '',
  updated_at: '2026-12-01T10:00:00Z', comments: 0, suggested: false, following: false, news: false, ...over,
});
const ticket = (over) => ({
  ...row(), revision: 4, text: 'The **latch** is loose.', created_by: 'Ana', created_at: '2026-12-01T10:00:00Z',
  chats: [], files: [], suggestion: null, activity: [], more: false, ...over,
});
const listed = (tickets, over) => ({ tickets, next: '', counts: { open: tickets.length, done: 0, wont: 0 }, labels: [], ...over });
const MEMBERS = {
  members: [
    { member_id: 'member_ana', name: 'Ana', me: true, read_only: false, role: 'admin' },
    { member_id: 'member_bo', name: '<b>Bo</b>', me: false, read_only: true, role: 'reader' },
    { member_id: 'member_cy', name: 'Cy', me: false, read_only: false, role: 'none' },
  ],
};
const ID = { team_id: 'team_1', project_id: 'project_a' };
const AT = { ...ID, number: 7 };
const IN_PROJECT = { ...ID, name: 'Garden', can_write: true };
const TICKET_PARAMS = { ...AT, name: 'Garden', can_write: true, backTo: { route: 'team-tickets', params: IN_PROJECT } };

async function open(t, factory, params, { handlers = {}, teams = [], state = { get: () => ({ teams }), subscribe() {} } } = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div class="rp-shell"><header id="head"></header><div id="host" class="rp-view"></div></div></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const calls = [];
  const went = [];
  const timers = new Map();
  let nextTimer = 0;
  let header = {};
  let place = 'team';
  const nav = {
    setHeader(next) {
      header = next;
      doc.getElementById('head').replaceChildren(...(next.trailing ? [next.trailing] : []));
    },
    go(route, given) { went.push({ route, params: given }); place = route; },
    back() { went.push({ route: 'back' }); place = 'list'; },
    place: () => place,
  };
  const transport = {
    async command(operation, given) {
      calls.push({ operation, params: given });
      if (handlers[operation]) return handlers[operation](given);
      if (operation === 'team.project.members') return copy(MEMBERS);
      return {};
    },
  };
  const env = { setTimer: (fn, ms) => { nextTimer += 1; timers.set(nextTimer, { fn, ms }); return nextTimer; }, clearTimer: (id) => { timers.delete(id); } };
  const view = factory({ transport, nav, jt, env, state });
  view.mount(doc.getElementById('host'), params);
  t.after(() => view.unmount());
  await settle();
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const key = (name) => all('[data-key]').filter((node) => !node.closest('[data-leaving]')).find((node) => node.getAttribute('data-key') === name);
  const tap = async (name) => {
    const node = key(name);
    assert.ok(node, `a control ${name}`);
    node.click();
    await settle();
  };
  const sheet = () => all('[data-role="sheet"]').filter((node) => !node.closest('[data-leaving]')).at(-1) || null;
  const said = () => sheet().querySelector('[role="status"]').textContent;
  const sent = (operation) => calls.filter((call) => call.operation === operation).map((call) => call.params);
  const type = (node, value) => {
    node.value = value;
    node.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    return node;
  };
  const runTimers = async (ms) => {
    for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.fn(); }
    await settle();
  };
  return { q, all, key, tap, sheet, said, sent, type, runTimers, went, host: () => doc.getElementById('host'), header: () => header };
}

const rows = (page) => page.all('#host .rp-ticket').map((node) => [node.querySelector('.rp-row__title').textContent, node.querySelector('.rp-row__fact')?.textContent || '']);
const subheads = (page) => page.all('#host .rp-subhead').map((node) => node.textContent);
const value = (page, key) => page.key(key).querySelector('.rp-set__v').textContent;
const choices = (page) => [...page.sheet().querySelectorAll('.rp-opt')].map((node) => node.textContent);

test('what is mine: by project, open ones first, the projects under it, and names stay text', async (t) => {
  const page = await open(t, createTeamTicketsView, { team_id: 'team_1' }, {
    handlers: {
      'team.tickets.mine': () => ({
        partial: true,
        tickets: [
          row({ number: 2, state: 'done', title: 'Old one', project_name: 'Garden' }),
          row({ number: 3, project_id: 'project_b', title: '<img src=x>', state: 'doing', project_name: '<i>Shed</i>', news: true }),
          row({ number: 4, title: 'Water', project_name: 'Garden' }),
        ],
      }),
      'team.projects.list': () => ({ projects: [{ project_id: 'project_a', name: 'Garden', role: 'reader' }, { project_id: 'project_b', name: '<i>Shed</i>', role: 'writer' }], conversations: [] }),
    },
  });
  assert.equal(page.header().title, 'Tickets');
  assert.deepEqual(page.sent('team.tickets.mine'), [{ team_id: 'team_1' }]);
  assert.deepEqual(subheads(page), ['<i>Shed</i>', 'Garden', 'In a project']);
  assert.deepEqual(rows(page).map(([title]) => title), ['#3 <img src=x>', '#4 Water', '#2 Old one']);
  assert.equal(page.q('#host img, #host i, #host b'), null);
  assert.equal(page.all('#host .rp-ticket .rp-dot').length, 1);
  assert.match(page.host().textContent, /Some projects did not answer\./);

  await page.tap('ticket:project_a:4');
  const { route, params } = page.went.at(-1);
  assert.equal(route, 'team-ticket');
  assert.deepEqual(params, {
    ...ID, number: 4, name: 'Garden', can_write: false, backTo: { route: 'team-tickets', params: { team_id: 'team_1', top: 0 } },
  });
  await page.tap('project:project_b');
  assert.deepEqual(page.went.at(-1), {
    route: 'team-tickets',
    params: {
      team_id: 'team_1', project_id: 'project_b', name: '<i>Shed</i>', can_write: true, backTo: { route: 'team-tickets', params: { team_id: 'team_1', top: 0 } },
    },
  });
});

test('nothing of mine, and a team the owner may only read', async (t) => {
  const page = await open(t, createTeamTicketsView, { team_id: 'team_1' }, {
    teams: [{ team_id: 'team_1', can_write: false }],
    handlers: {
      'team.tickets.mine': () => ({ partial: false, tickets: [] }),
      'team.projects.list': () => ({ projects: [{ project_id: 'project_a', name: 'Garden', role: 'writer' }], conversations: [] }),
    },
  });
  assert.equal(page.q('#host .rp-empty').textContent, 'Tickets that are yours to do show here.');
  assert.doesNotMatch(page.host().textContent, /did not answer/);
  await page.tap('project:project_a');
  assert.equal(page.went.at(-1).params.can_write, false);
});

test('a project’s open tickets by state, each with the facts that are there', async (t) => {
  const page = await open(t, createTeamTicketsView, IN_PROJECT, {
    handlers: {
      'team.tickets.list': () => listed([
        row({ number: 1, title: 'Later', due: '2999-03-02', comments: 1 }),
        row({ number: 2, title: 'Now', state: 'doing', assignee: 'member_ana', assignee_name: 'Ana', label: 'bug', due: '2000-01-05', comments: 3, news: true }),
        row({ number: 3, title: 'Look', state: 'review' }),
      ], { counts: { open: 3, done: 2, wont: 0 } }),
    },
  });
  assert.equal(page.header().title, 'Tickets');
  assert.equal(page.header().sub, 'Garden');
  assert.deepEqual(page.sent('team.tickets.list'), [{ ...ID, group: 'open' }]);
  assert.deepEqual(page.all('#host [role="radio"]').map((node) => node.textContent), ['Open 3', 'Done 2', 'Won’t do 0']);
  assert.deepEqual(subheads(page), ['Doing', 'In review', 'To do']);
  assert.deepEqual(rows(page), [
    ['#2 Now', `Ana · bug · Due ${shortDay(new Date(2000, 0, 5))}, late · 3 comments`],
    ['#3 Look', ''],
    ['#1 Later', `Due ${shortDay(FAR)} · 1 comment`],
  ]);
  assert.equal(page.all('#host .rp-ticket .rp-dot').length, 1);
  await page.tap('ticket:project_a:2');
  assert.deepEqual(page.went.at(-1), {
    route: 'team-ticket',
    params: {
      ...AT, number: 2, name: 'Garden', can_write: true, backTo: { route: 'team-tickets', params: { ...IN_PROJECT, group: 'open', find: '', shown: 3, top: 0 } },
    },
  });
});

test('groups, find after a rest, an older answer dropped, and Show more once', async (t) => {
  const waiting = [];
  let answer = (params) => listed(params.group === 'done' ? [] : [row()]);
  const page = await open(t, createTeamTicketsView, IN_PROJECT, { handlers: { 'team.tickets.list': (params) => answer(params) } });
  page.q('#host [role="radio"][data-value="done"]').click();
  await settle();
  assert.equal(page.q('#host .rp-empty').textContent, 'Finished tickets show here.');
  page.q('#host [role="radio"][data-value="wont"]').click();
  await settle();
  page.q('#host [role="radio"][data-value="open"]').click();
  await settle();

  answer = () => { const next = later(); waiting.push(next); return next.promise; };
  const find = page.q('#host .rp-search .inv-text-field-control');
  page.type(find, 'ga');
  await page.runTimers(300);
  page.type(find, 'gat');
  page.type(find, ' gate ');
  assert.equal(waiting.length, 1, 'nothing is asked while the keys go on');
  waiting[0].resolve(listed([row({ title: 'stale' })]));
  await settle();
  assert.deepEqual(rows(page).map(([title]) => title), ['#7 Fix the gate']);
  await page.runTimers(300);
  assert.deepEqual(page.sent('team.tickets.list').slice(-2), [{ ...ID, group: 'open', find: 'ga' }, { ...ID, group: 'open', find: 'gate' }]);
  waiting[1].resolve(listed([row({ number: 9, title: 'Gate two' })], { next: 'abc' }));
  await settle();
  assert.equal(page.q('#host .rp-search .inv-text-field-control'), find, 'the field is not drawn again');
  assert.deepEqual(rows(page).map(([title]) => title), ['#9 Gate two']);

  page.key('more').click();
  page.key('more').click();
  await settle();
  assert.equal(waiting.length, 3);
  assert.deepEqual(page.sent('team.tickets.list').at(-1), { ...ID, group: 'open', find: 'gate', cursor: 'abc' });
  waiting[2].resolve(listed([row({ number: 8, title: 'Gate one' })]));
  await settle();
  assert.deepEqual(rows(page).map(([title]) => title), ['#9 Gate two', '#8 Gate one']);
  assert.equal(page.key('more'), undefined);

  page.type(find, 'zzz');
  await page.runTimers(300);
  waiting[3].resolve(listed([]));
  await settle();
  assert.equal(page.q('#host .rp-empty').textContent, 'No tickets match.');
});

test('coming back keeps the group, the words, what was shown and the scroll place', async (t) => {
  const page = await open(t, createTeamTicketsView, {
    ...IN_PROJECT, group: 'done', find: 'gate', shown: 2, top: 40,
  }, {
    handlers: {
      'team.tickets.list': (params) => (params.cursor
        ? listed([row({ number: 8, state: 'done' })])
        : listed([row({ number: 9, state: 'done' })], { next: 'abc' })),
    },
  });
  assert.deepEqual(page.sent('team.tickets.list'), [{ ...ID, group: 'done', find: 'gate' }, { ...ID, group: 'done', find: 'gate', cursor: 'abc' }]);
  assert.equal(page.q('#host [role="radio"][data-value="done"]').getAttribute('aria-checked'), 'true');
  assert.equal(page.q('#host .rp-search .inv-text-field-control').value, 'gate');
  assert.equal(page.all('#host .rp-ticket').length, 2);
  assert.equal(page.q('#host .rp-body').scrollTop, 40);
});

test('a list that cannot be read says why and offers Try again; a failed Show more keeps the rows', async (t) => {
  let answer = refuse('invalid_request', 'tickets_off');
  const page = await open(t, createTeamTicketsView, IN_PROJECT, { handlers: { 'team.tickets.list': () => answer() } });
  assert.match(page.host().textContent, /Tickets are off in this project\./);
  answer = () => listed([row()], { next: 'abc' });
  await page.tap('retry-tickets');
  assert.equal(page.all('#host .rp-ticket').length, 1);
  answer = refuse('network');
  await page.tap('more');
  assert.match(page.host().textContent, /Could not reach your PC\./);
  assert.equal(page.all('#host .rp-ticket').length, 1);
  assert.ok(page.key('more'));
});

test('read only: New ticket is greyed and says why', async (t) => {
  const page = await open(t, createTeamTicketsView, { ...IN_PROJECT, can_write: false }, { handlers: { 'team.tickets.list': () => listed([]) } });
  const add = page.header().trailing;
  assert.equal(add.disabled, true);
  assert.equal(add.getAttribute('aria-description'), 'Only writers can change a ticket. You can comment.');
  assert.match(page.host().textContent, /Only writers can change a ticket\. You can comment\./);
});

test('a new ticket: the editor with who, label and day; a refusal keeps it open; made once, then opened', async (t) => {
  let answer = refuse('invalid_request', 'ticket_limit');
  const page = await open(t, createTeamTicketsView, IN_PROJECT, {
    handlers: { 'team.tickets.list': () => listed([], { labels: ['bug', '<u>ui</u>'] }), 'team.ticket.create': () => answer() },
  });
  assert.equal(page.q('#host .rp-empty').textContent, 'Things to do in this project show here.');
  page.header().trailing.click();
  await settle();
  assert.equal(page.sheet().querySelector('h2').textContent, 'New ticket');
  const save = page.key('save-ticket');
  assert.equal(save.disabled, true);
  const title = page.type(page.key('ticket-title'), '  Paint it ');
  const text = page.type(page.key('ticket-text'), 'Green.');
  assert.equal(title.getAttribute('maxlength'), '120');
  assert.equal(text.getAttribute('maxlength'), '8000');
  assert.equal(save.disabled, false);

  await page.tap('field-who');
  assert.deepEqual(page.sheet().textContent.includes('Cy'), false);
  await page.tap('pick:member_bo');
  assert.equal(page.key('field-who').querySelector('.rp-set__v').textContent, '<b>Bo</b>');
  await page.tap('field-label');
  assert.deepEqual(page.sheet().querySelectorAll('.rp-opt').length, 3);
  assert.equal(page.sheet().querySelector('u'), null);
  await page.tap('pick:bug');
  await page.tap('field-due');
  page.type(page.key('due-day'), '2999-03-02');
  await page.tap('save-day');
  assert.equal(value(page, 'field-due'), shortDay(FAR));
  assert.deepEqual(page.sent('team.ticket.create'), []);

  await page.tap('save-ticket');
  assert.equal(page.said(), 'This project cannot hold more tickets.');
  assert.equal(title.value, '  Paint it ');
  assert.equal(text.value, 'Green.');
  const made = later();
  answer = () => made.promise;
  save.click();
  save.click();
  await settle();
  const params = { ...ID, title: 'Paint it', text: 'Green.', assignee: 'member_bo', label: 'bug', due: '2999-03-02' };
  assert.deepEqual(page.sent('team.ticket.create'), [params, params]);
  made.resolve({ ticket: ticket({ number: 12 }) });
  await settle();
  assert.equal(page.sheet(), null);
  assert.equal(page.went.at(-1).route, 'team-ticket');
  assert.equal(page.went.at(-1).params.number, 12);
  assert.equal(page.went.at(-1).params.backTo.route, 'team-tickets');
  // With only a title, nothing it does not have is sent.
  page.header().trailing.click();
  await settle();
  page.type(page.key('ticket-title'), 'Bare');
  await page.tap('save-ticket');
  assert.deepEqual(page.sent('team.ticket.create').at(-1), { ...ID, title: 'Bare', text: '' });
});

async function openTicket(t, { over = {}, handlers = {}, params = TICKET_PARAMS, ...more } = {}) {
  const box = { ticket: ticket(over) };
  const page = await open(t, createTeamTicketView, params, { handlers: { 'team.ticket.get': () => ({ ticket: copy(box.ticket) }), ...handlers }, ...more });
  return { ...page, box };
}

test('a ticket: its title, fields, text, chats, files and activity, all of it as text', async (t) => {
  const page = await openTicket(t, {
    over: {
      title: '<img src=x>', state: 'review', assignee: 'member_ana', assignee_name: 'Ana', label: 'bug', due: '2999-03-02',
      text: 'The **latch** <img src=x onerror=1>', chats: [{ session_id: 'sess_1', title: '' }], files: ['src/<b>gate</b>.js'],
      activity: [
        { kind: 'created', by: 'Ana', at: '2026-12-01T10:00:00Z' },
        { kind: 'state', by: 'Ana', at: '2026-12-01T10:00:00Z', to: 'done' },
        { kind: 'assignee', by: 'Ana', at: '2026-12-01T10:00:00Z', to: 'Ana' },
        { kind: 'assignee', by: 'Ana', at: '2026-12-01T10:00:00Z', to: 'Bo' },
        { kind: 'due', by: 'Ana', at: '2026-12-01T10:00:00Z', to: '' },
        { kind: 'label', by: '', at: '2026-12-01T10:00:00Z', to: '<s>x</s>' },
        { kind: 'comment', by: '<i>Bo</i>', at: '2026-12-01T10:00:00Z', text: 'Look *here* <script>x()</script>', edited: true },
        { kind: 'comment', by: 'Bo', at: '2026-12-01T10:00:00Z', gone: true },
        { kind: 'whatever', by: 'Ana', at: '' },
      ],
      more: true,
    },
  });
  assert.equal(page.header().title, '#7');
  assert.equal(page.header().sub, 'Garden');
  assert.deepEqual(page.sent('team.ticket.get'), [AT]);
  assert.equal(page.q('#host h2').textContent, '<img src=x>');
  assert.deepEqual(['field-state', 'field-who', 'field-label', 'field-due'].map((key) => value(page, key)), ['In review', 'Ana', 'bug', shortDay(FAR)]);
  assert.equal(page.q('#host .rp-md strong').textContent, 'latch');
  assert.equal(page.q('#host img, #host script, #host b, #host i, #host s'), null);
  assert.deepEqual(subheads(page), ['Chats', 'Files', 'Activity']);
  assert.equal(page.q('#host .rp-ticket__files').textContent, 'src/<b>gate</b>.js');
  assert.deepEqual(page.all('#host .rp-ticket__event').map((node) => node.textContent), [
    'Ana made this', 'Ana moved it to Done', 'Ana took it', 'Ana gave it to Bo', 'Ana removed the due date', 'Jenny labelled it <s>x</s>', 'Ana changed this ticket',
  ]);
  const comments = page.all('#host .rp-ticket__comment');
  assert.equal(comments[0].querySelector('.rp-ticket__who').textContent, `<i>Bo</i> · ${shortDay(new Date('2026-12-01T10:00:00Z'))} · edited`);
  assert.equal(comments[0].querySelector('em').textContent, 'here');
  assert.match(comments[1].textContent, /Deleted/);
  assert.match(page.host().textContent, /Older entries are on your PC\./);
  assert.equal(page.q('#host [data-role="composer"]').hidden, false);

  await page.tap('chat:sess_1');
  assert.deepEqual(page.went.at(-1), {
    route: 'team-room',
    params: {
      team_id: 'team_1', can_write: true, kind: 'project', project_id: 'project_a', session_id: 'sess_1', name: '',
      backTo: { route: 'team-ticket', params: TICKET_PARAMS },
    },
  });
});

test('each field sends only itself on the revision read; the one in use sends nothing', async (t) => {
  let revision = 4;
  const state = {};
  const page = await openTicket(t, {
    over: { assignee: 'member_ana', assignee_name: 'Ana', label: 'bug', due: '2999-03-02' },
    handlers: {
      'team.ticket.update': () => { revision += 1; return { ticket: ticket({ revision, ...state }) }; },
      'team.tickets.list': () => listed([], { labels: ['bug', 'ui'] }),
    },
  });
  await page.tap('field-state');
  await page.tap('pick:todo');
  assert.equal(page.sheet(), null);
  assert.deepEqual(page.sent('team.ticket.update'), []);

  state.state = 'doing';
  await page.tap('field-state');
  assert.deepEqual(choices(page), ['To do', 'Doing', 'In review', 'Done', 'Won’t do']);
  await page.tap('pick:doing');
  assert.equal(page.sheet(), null);
  assert.equal(value(page, 'field-state'), 'Doing');

  await page.tap('field-who');
  assert.deepEqual(page.sent('team.project.members'), [ID]);
  assert.deepEqual(choices(page), ['Nobody', 'Ana (you)', '<b>Bo</b>']);
  assert.equal(page.sheet().querySelector('b'), null);
  state.assignee = 'member_bo';
  await page.tap('pick:member_bo');
  state.assignee = '';
  state.label = 'x';
  await page.tap('field-who');
  await page.tap('pick-none');

  await page.tap('field-label');
  assert.deepEqual(page.sent('team.tickets.list'), [{ ...ID, group: 'open' }]);
  assert.deepEqual(choices(page), ['None', 'bug', 'ui', 'x']);
  const fresh = page.type(page.key('new-label'), ' gate ');
  assert.equal(fresh.getAttribute('maxlength'), '24');
  await page.tap('add-label');
  await page.tap('field-label');
  await page.tap('pick-none');

  state.due = '2999-03-02';
  await page.tap('field-due');
  page.type(page.key('due-day'), '2999-04-01');
  await page.tap('save-day');
  await page.tap('field-due');
  await page.tap('pick-none');

  assert.deepEqual(page.sent('team.ticket.update'), [
    { ...AT, revision: 4, state: 'doing' },
    { ...AT, revision: 5, assignee: 'member_bo' },
    { ...AT, revision: 6, assignee: null },
    { ...AT, revision: 7, label: 'gate' },
    { ...AT, revision: 8, label: null },
    { ...AT, revision: 9, due: '2999-04-01' },
    { ...AT, revision: 10, due: null },
  ]);
});

test('Edit sends only what changed; a ticket changed meanwhile is said, read again, and the words stay', async (t) => {
  let answer = null;
  const page = await openTicket(t, { handlers: { 'team.ticket.update': () => answer() } });
  await page.tap('edit');
  const title = page.key('ticket-title');
  const text = page.key('ticket-text');
  const save = page.key('save-ticket');
  assert.deepEqual([title.value, text.value, save.disabled], ['Fix the gate', 'The **latch** is loose.', true]);
  assert.equal(page.sheet().querySelector('[data-key="field-who"]'), null);
  page.type(text, 'Oil it.');
  answer = () => { page.box.ticket = ticket({ revision: 6, title: 'Fix the back gate' }); throw refusal('stale_approval', 'ticket_conflict'); };
  await page.tap('save-ticket');
  assert.equal(page.said(), 'Someone changed this ticket just now. Here is the latest.');
  assert.equal(text.value, 'Oil it.');
  assert.equal(page.q('#host h2').textContent, 'Fix the back gate');

  const done = later();
  answer = () => done.promise;
  save.click();
  save.click();
  await settle();
  assert.deepEqual(page.sent('team.ticket.update'), [{ ...AT, revision: 4, text: 'Oil it.' }, { ...AT, revision: 6, text: 'Oil it.' }]);
  done.resolve({ ticket: ticket({ revision: 7, text: 'Oil it.' }) });
  await settle();
  assert.equal(page.sheet(), null);
  assert.equal(page.q('#host .rp-md').textContent.trim(), 'Oil it.');
});

test('a refusal keeps a choice sheet open with its words; a double tap sends once', async (t) => {
  let answer = refuse('desktop_only', 'team_read_only');
  const page = await openTicket(t, { handlers: { 'team.ticket.update': () => answer() } });
  await page.tap('field-state');
  await page.tap('pick:done');
  assert.equal(page.said(), 'You can read here, not write.');
  const done = later();
  answer = () => done.promise;
  page.key('pick:done').click();
  page.key('pick:done').click();
  await settle();
  assert.equal(page.sent('team.ticket.update').length, 2);
  done.reject(refusal('check_needed', ''));
  await settle();
  assert.equal(page.said(), '');
  answer = () => ({ ticket: ticket({ revision: 5 }) });
  await page.tap('pick:todo');
  assert.deepEqual(page.sent('team.ticket.update').at(-1), { ...AT, revision: 4, state: 'todo' }, 'after a refusal the old value is sent too');
  assert.equal(page.sheet(), null);
});

test('a suggestion waits for a tap; Accept and Dismiss say which, then read again', async (t) => {
  const suggestion = { id: 'sug_1', state: 'done', because: '<b>The latch holds.</b>' };
  let answer = refuse('stale_approval', 'ticket_suggestion_closed');
  const page = await openTicket(t, { over: { suggestion }, handlers: { 'team.ticket.decide': () => answer() } });
  assert.match(page.host().textContent, /Jenny suggests: Done/);
  assert.match(page.host().textContent, /<b>The latch holds\.<\/b>/);
  assert.equal(page.q('#host b'), null);
  assert.deepEqual(page.sent('team.ticket.decide'), [], 'never applied without the tap');
  assert.equal(value(page, 'field-state'), 'To do');

  await page.tap('accept');
  assert.match(page.host().textContent, /It changed since you opened it\./);
  answer = () => { page.box.ticket = ticket({ revision: 5 }); return { done: true }; };
  const dismiss = page.key('dismiss');
  dismiss.click();
  dismiss.click();
  await settle();
  assert.deepEqual(page.sent('team.ticket.decide'), [{ ...ID, suggestion_id: 'sug_1', accept: true }, { ...ID, suggestion_id: 'sug_1', accept: false }]);
  assert.equal(page.key('accept'), undefined);
});

test('More: Follow and Stop following', async (t) => {
  const page = await openTicket(t, {
    handlers: { 'team.ticket.follow': (params) => { page.box.ticket.following = params.on; return { following: params.on }; } },
  });
  await page.tap('ticket-more');
  assert.equal(page.key('follow').textContent, 'Follow');
  await page.tap('follow');
  assert.equal(page.sheet(), null);
  await page.tap('ticket-more');
  assert.equal(page.key('follow').textContent, 'Stop following');
  await page.tap('follow');
  assert.deepEqual(page.sent('team.ticket.follow'), [{ ...AT, on: true }, { ...AT, on: false }]);
});

test('Delete asks once, goes back to the list, and Undo puts it back and reads the list again', async (t) => {
  let answer = refuse('desktop_only', 'team_refused');
  const page = await openTicket(t, {
    handlers: { 'team.ticket.delete': () => answer(), 'team.ticket.restore': () => ({ ticket: ticket() }) },
  });
  await page.tap('ticket-more');
  await page.tap('delete');
  assert.equal(page.sheet().querySelector('h2').textContent, 'Delete #7?');
  assert.match(page.sheet().textContent, /It can be put back for a while\./);
  await page.tap('keep');
  assert.deepEqual(page.sent('team.ticket.delete'), []);
  await page.tap('ticket-more');
  await page.tap('delete');
  await page.tap('confirm-delete');
  assert.equal(page.said(), 'Only a project admin can delete a ticket.');
  answer = () => ({ done: true });
  const yes = page.key('confirm-delete');
  yes.click();
  yes.click();
  await settle();
  assert.deepEqual(page.sent('team.ticket.delete'), [{ ...AT, revision: 4 }, { ...AT, revision: 4 }]);
  assert.deepEqual(page.went, [{ route: 'back' }]);
  assert.match(page.q('[data-role="toast"]').textContent, /Deleted #7\..*Undo/);
  page.q('[data-action="toast-action"]').click();
  await settle();
  assert.deepEqual(page.sent('team.ticket.restore'), [AT]);
  assert.deepEqual(page.went.at(-1), { route: 'team-tickets', params: IN_PROJECT });
});

test('a comment is sent once, keeps its text when it fails or the ticket is left, and clears when it went', async (t) => {
  let answer = refuse('invalid_request', 'ticket_comment_limit');
  const state = { get: () => ({}), subscribe() {} };
  const page = await openTicket(t, { state, handlers: { 'team.ticket.comment': () => answer() } });
  const field = page.key('comment');
  const send = page.key('send-comment');
  assert.equal(field.getAttribute('maxlength'), '4000');
  assert.equal(send.disabled, true);
  page.type(field, '  Done today. ');
  await page.tap('send-comment');
  assert.equal(page.q('#host [data-role="field-error"]').textContent, 'This ticket cannot hold more comments.');
  for (const again of [field, (await openTicket(t, { state })).key('comment')]) assert.equal(again.value, '  Done today. ');
  const done = later();
  answer = () => done.promise;
  send.click();
  send.click();
  await settle();
  assert.deepEqual(page.sent('team.ticket.comment'), [{ ...AT, text: 'Done today.' }, { ...AT, text: 'Done today.' }]);
  done.resolve({ ticket: ticket({ activity: [{ kind: 'comment', by: 'Ana', at: '', text: 'Done today.', edited: false }] }) });
  await settle();
  assert.equal(field.value, '');
  assert.equal(page.all('#host .rp-ticket__comment').length, 1);
  assert.equal((await openTicket(t, { state })).key('comment').value, '');
});

test('read only: the fields, Edit, the suggestion and Delete are greyed with the reason; comments stay', async (t) => {
  const page = await openTicket(t, {
    over: { suggestion: { id: 'sug_1', state: 'done', because: '' } }, params: { ...TICKET_PARAMS, can_write: false },
  });
  for (const key of ['field-state', 'field-who', 'field-label', 'field-due', 'edit', 'accept', 'dismiss']) assert.equal(page.key(key).disabled, true, key);
  assert.match(page.host().textContent, /Only writers can change a ticket\. You can comment\./);
  page.type(page.key('comment'), 'A note');
  assert.equal(page.key('send-comment').disabled, false);
  await page.tap('ticket-more');
  assert.equal(page.key('delete').disabled, true);
  assert.match(page.key('delete').textContent, /Only writers can change a ticket/);
  assert.equal(page.key('follow').disabled, false);
});

test('a ticket that is gone says so, and nothing can be sent for it', async (t) => {
  const page = await openTicket(t, { handlers: { 'team.ticket.get': refuse('not_found', '') } });
  assert.match(page.host().textContent, /That is no longer available\./);
  assert.equal(page.header().trailing.disabled, true);
  assert.equal(page.q('#host [data-role="composer"]').hidden, true);
});
