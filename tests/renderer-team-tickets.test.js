'use strict';
// new-test-file: a new surface (row 272 slice S2: the project page's Tickets view, its list and board, and My tickets;
// renderer/team/renderer-team-tickets*.js). Real modules over the team harness bridge, every payload checked as main checks it.

const test = require('node:test');
const assert = require('node:assert/strict');

const { P1, P2, OTHER, DOT, MAYA, LENA, project, listAnswer, openProjects, projectRow, region, flush, memberTeam } = require('./helpers/team-project-renderer-host');
const { elapse } = require('./helpers/team-settings-harness');

const AT = '2026-12-01T10:00:00.000Z';
const day = (offset) => { const d = new Date(); d.setDate(d.getDate() + offset); return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-'); };
const row = (number, over = {}) => ({ number, rev: 1, title: 'Ticket number ' + number, state: 'todo', assignee: null, holder_left: false, label: null, due: null,
  created_by: MAYA, created_at: AT, updated_at: AT, closed_at: null, comments: 0, suggested: false, following: false, news: null, ...over });
const whole = (r) => ({ text: '', source: null, chats: [], work: [], suggestion: null, activity: [{ seq: 1, at: AT, by: MAYA, kind: 'created' }], more: false, ...r });
const closed = (state) => state === 'done' || state === 'wont';
const gone = { ok: false, error: { code: 'CMP-TEAM-0001', reason: 'team_ticket_not_found' } };
// The host's answers over one mutable list of rows, already in the host's order.
function host(rows, over = {}) {
  const passes = (r, p) => (!p.who || (p.who === 'none' ? r.holder_left || !r.assignee : !r.holder_left && r.assignee === p.who)) && (!p.label || r.label === p.label)
    && (!p.find || r.title.toLowerCase().includes(p.find.toLowerCase()));
  return {
    ticketsList: (p) => {
      const found = rows.filter((r) => passes(r, p));
      const counts = { todo: 0, doing: 0, review: 0, done: 0, wont: 0 };
      for (const r of found) counts[r.state] += 1;
      return { ok: true, tickets: found.filter((r) => (p.group === 'open' ? !closed(r.state) : r.state === p.group)).map((r) => ({ ...r })), next: null, counts,
        labels: [...new Set(rows.map((r) => r.label).filter(Boolean))] };
    },
    ticketGet: (p) => { const r = rows.find((x) => x.number === p.number); return r ? { ok: true, ticket: whole({ ...r }) } : gone; },
    ticketsMine: { ok: true, tickets: [], partial: false },
    ticketSeen: { ok: true },
    ticketsTrash: { ok: true, tickets: [] },
    ticketSources: { ok: true, tickets: [], drafts: [], read: [], ticket: null }, // the chat's chips (renderer-team-ticket-links.js)
    ...over,
  };
}
const SAMPLE = () => [row(3, { state: 'doing', assignee: DOT, title: 'Fix the palette loader' }), row(4, { state: 'review', assignee: MAYA, label: 'site' }),
  row(9, { due: day(0), title: 'Ship the footer' }), row(8, { assignee: LENA, holder_left: true }), row(7, { label: 'docs' }),
  row(2, { state: 'done', closed_at: AT, assignee: DOT, title: 'Old palette notes' }), row(1, { state: 'wont', closed_at: AT })];

const intents = [];
async function openPage(t, { rows = SAMPLE(), answers = {}, list = listAnswer({ tickets: true }), projectId = P1, tickets = true } = {}) {
  for (const name of ['tickets-data', 'ticket', 'ticket-form', 'tickets', 'tickets-mine']) {
    try { delete require.cache[require.resolve('../renderer/team/renderer-team-' + name)]; } catch (_error) { /* not written yet */ }
  }
  const opened = await openProjects({ list, answers: { ...host(rows), ...answers } });
  const { h } = opened;
  globalThis.DOMPurify = require('dompurify')(h.window);
  // As in the app: the page's one DOMPurify carries the Markdown rules (gate 2026-12-23, tickets lost their classes and fields).
  globalThis.DOMPurify.addHook('afterSanitizeAttributes', require('../shared/safe-markdown').hardenAttributes);
  globalThis.rendererTeamNotify = { request: (intent) => intents.push(intent) };
  intents.length = 0;
  t.after(() => { h.restore(); delete globalThis.DOMPurify; delete globalThis.rendererTeamNotify; });
  projectRow(h, projectId).click();
  await flush();
  if (tickets) { seg(h, 'teamProjectView', 'tickets').click(); await flush(); }
  return { ...opened, rows };
}
const doc = (h) => h.window.document;
const seg = (h, id, value) => doc(h).querySelector(`[data-inv-segmented="${id}"] [data-value="${value}"]`);
const q = (h, selector) => region(h).querySelector(selector);
const qa = (h, selector) => [...region(h).querySelectorAll(selector)];
const groups = (h) => qa(h, '[data-tk-group]').map((el) => el.dataset.tkGroup);
const numbers = (h, scope) => [...q(h, scope).querySelectorAll('[data-tk-act="open"]')].map((el) => Number(el.dataset.n));
const act = (h, name, extra = '') => q(h, `[data-tk-act="${name}"]${extra}`);
const rowOf = (h, n) => act(h, 'open', `[data-n="${n}"]`);
const listReads = (h) => h.sent('ticketsList').map((call) => call.payload.group);
const choose = async (h, id, value) => { const el = doc(h).getElementById(id); el.value = value; el.dispatchEvent(new h.window.Event('change', { bubbles: true })); await flush(); };
const find = (h, value) => elapse(250, () => { const el = q(h, '[data-tk-find]'); el.value = value; el.dispatchEvent(new h.window.Event('input', { bubbles: true })); });
const drag = async (h, n, state) => {
  const fire = (el, type) => el.dispatchEvent(new h.window.Event(type, { bubbles: true, cancelable: true }));
  fire(q(h, `.tk-card[data-n="${n}"]`), 'dragstart');
  fire(q(h, `[data-tk-col="${state}"]`), 'dragover');
  fire(q(h, `[data-tk-col="${state}"]`), 'drop');
  await flush();
};
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

test('the list groups the open rows as Doing, In review, To do, keeps the host order inside, and reads a closed group only when unfolded', async (t) => {
  const { h } = await openPage(t);
  assert.deepEqual(groups(h), ['doing', 'review', 'todo', 'done', 'wont']);
  assert.deepEqual(numbers(h, '[data-tk-group="todo"]'), [9, 8, 7]);
  assert.deepEqual(qa(h, '.tk-group__head .team-set-count').map((el) => el.textContent), ['1', '1', '3', '1', '1']);
  assert.deepEqual(listReads(h), ['open'], 'nothing closed is read while folded');
  assert.equal(rowOf(h, 9).querySelector('.tk-due').textContent, 'Today');
  assert.equal(rowOf(h, 9).querySelector('.tk-due').dataset.soon, 'true');
  assert.match(rowOf(h, 8).getAttribute('aria-label'), /Lena \(left\)/);
  assert.match(q(h, '[data-tk-part="foot"]').textContent, /Shared with the members of jenny-site\. The host can read them\./);
  act(h, 'fold', '[data-group="done"]').click();
  await flush();
  assert.deepEqual(listReads(h), ['open', 'done']);
  assert.deepEqual(numbers(h, '[data-tk-group="done"]'), [2]);
  act(h, 'fold', '[data-group="done"]').click();
  act(h, 'fold', '[data-group="done"]').click();
  await flush();
  assert.equal(listReads(h).length, 2, 'a held group is not read again');
});

test('who, label and find narrow the held rows; closed groups are asked of the host; no match offers to clear', async (t) => {
  const { h } = await openPage(t);
  await choose(h, 'teamTicketsWho', DOT);
  assert.deepEqual(numbers(h, '[data-tk-list]'), [3]);
  assert.equal(h.sent('ticketsList').at(-1).payload.who, DOT);
  assert.equal(q(h, '[data-tk-group="done"] .team-set-count').textContent, '1');
  await choose(h, 'teamTicketsWho', 'none');
  assert.deepEqual(numbers(h, '[data-tk-group="todo"]'), [9, 8, 7], 'a holder who left counts as nobody');
  await choose(h, 'teamTicketsWho', '');
  await choose(h, 'teamTicketsLabel', 'docs');
  assert.deepEqual(numbers(h, '[data-tk-list]'), [7]);
  await choose(h, 'teamTicketsLabel', '');
  const before = h.sent('ticketsList').length;
  await find(h, 'palette');
  assert.deepEqual(numbers(h, '[data-tk-list]'), [3, 2], 'a find opens the groups');
  assert.deepEqual(h.sent('ticketsList').slice(before).map((c) => c.payload.group + ' ' + c.payload.find).sort(), ['done palette', 'wont palette']);
  await find(h, 'nothing at all');
  assert.match(q(h, '[data-tk-list]').textContent, /No tickets match\./);
  act(h, 'clear').click();
  await flush();
  assert.equal(q(h, '[data-tk-find]').value, '');
  assert.deepEqual(numbers(h, '[data-tk-group="todo"]'), [9, 8, 7]);
});

test('one tickets_changed push reads that one ticket once and never the list; an older one is ignored; a gone ticket is dropped', async (t) => {
  const { h, push, rows } = await openPage(t);
  const lists = h.sent('ticketsList').length;
  Object.assign(rows[0], { state: 'review', rev: 2 });
  push({ kind: 'tickets_changed', project_id: P1, number: 3, rev: 2, change: 'moved' });
  await flush();
  assert.equal(h.sent('ticketGet').length, 1);
  assert.equal(h.sent('ticketsList').length, lists);
  assert.deepEqual(numbers(h, '[data-tk-group="review"]').sort(), [3, 4]);
  push({ kind: 'tickets_changed', project_id: P1, number: 3, rev: 1, change: 'updated' });
  push({ kind: 'tickets_changed', project_id: P2, number: 3, rev: 9, change: 'updated' });
  push({ kind: 'tickets_changed', project_id: P1, number: 0, rev: 9, change: 'suggested' });
  await flush();
  assert.equal(h.sent('ticketGet').length, 1, 'older, another project, or no ticket: nothing is read');
  rows.splice(rows.findIndex((r) => r.number === 7), 1);
  push({ kind: 'tickets_changed', project_id: P1, number: 7, rev: 2, change: 'deleted' });
  await flush();
  assert.equal(h.sent('ticketGet').length, 2);
  assert.equal(rowOf(h, 7), null);
  assert.equal(h.sent('ticketsList').length, lists);
});

test('a closed group asked under a filter that changed meanwhile is asked again, never left loading', async (t) => {
  const late = deferred();
  const rows = SAMPLE();
  const answer = host(rows).ticketsList;
  const { h } = await openPage(t, { rows, answers: { ticketsList: (p) => (p.find === 'pal' ? late.promise : answer(p)) } });
  await find(h, 'pal');
  await find(h, 'palette');
  late.resolve(answer({ group: 'done', find: 'pal' }));
  await flush();
  assert.deepEqual(numbers(h, '[data-tk-list]'), [3, 2]);
  assert.equal(q(h, '[data-tk-list] [aria-busy="true"]'), null);
});

test('what others change while the list is first read is in it: one made, one deleted, and the counts', async (t) => {
  const late = deferred();
  const rows = SAMPLE();
  const answer = host(rows);
  const { h, push } = await openPage(t, { rows, answers: { ticketsList: (p) => (p.group === 'open' ? late.promise : answer.ticketsList(p)) } });
  const before = answer.ticketsList({ group: 'open' });
  rows.push(row(10, { title: 'Made meanwhile' }));
  push({ kind: 'tickets_changed', project_id: P1, number: 10, rev: 1, change: 'created' });
  rows.splice(rows.findIndex((r) => r.number === 7), 1);
  push({ kind: 'tickets_changed', project_id: P1, number: 7, rev: 2, change: 'deleted' });
  await flush();
  late.resolve(before);
  await flush();
  assert.deepEqual(numbers(h, '[data-tk-group="todo"]').sort((a, b) => a - b), [8, 9, 10]);
  assert.equal(q(h, '[data-tk-group="todo"] .team-set-count').textContent, '3');
  assert.equal(q(h, '[data-tk-group="done"] .team-set-count').textContent, '1');
});

test('a group draws a hundred rows at a time, and nothing is drawn beneath an open ticket', async (t) => {
  const rows = Array.from({ length: 230 }, (_, i) => row(300 - i));
  const { h, push } = await openPage(t, { rows });
  assert.equal(q(h, '[data-tk-group="todo"] .team-set-count').textContent, '230');
  assert.equal(numbers(h, '[data-tk-group="todo"]').length, 100);
  act(h, 'more', '[data-group="todo"]').click();
  await flush();
  assert.equal(numbers(h, '[data-tk-group="todo"]').length, 200);
  act(h, 'more', '[data-group="todo"]').click();
  await flush();
  assert.equal(numbers(h, '[data-tk-group="todo"]').length, 230);
  assert.equal(act(h, 'more', '[data-group="todo"]'), null);
  rowOf(h, 300).click();
  await flush();
  Object.assign(rows[1], { title: 'Renamed meanwhile', rev: 2 });
  push({ kind: 'tickets_changed', project_id: P1, number: 299, rev: 2, change: 'updated' });
  await flush();
  assert.doesNotMatch(rowOf(h, 299).textContent, /Renamed meanwhile/);
  act(h, 'back').click();
  await flush();
  assert.match(rowOf(h, 299).textContent, /Renamed meanwhile/);
});

test('an answer that arrives after the view moved to another project changes nothing', async (t) => {
  const late = deferred();
  const rows = SAMPLE();
  const answer = host(rows);
  const { h } = await openPage(t, { rows, answers: { ticketsList: (p) => (p.project_id === P1 ? late.promise : { ...answer.ticketsList(p), tickets: [row(50, { title: 'Contrast' })], counts: { todo: 1, doing: 0, review: 0, done: 0, wont: 0 } }) } });
  assert.ok(q(h, '[aria-busy="true"]'), 'loading rows while the list is on its way');
  projectRow(h, P2).click();
  await flush();
  seg(h, 'teamProjectView', 'tickets').click();
  await flush();
  late.resolve(answer.ticketsList({ project_id: P1, group: 'open' }));
  await flush();
  assert.deepEqual(numbers(h, '[data-tk-list]'), [50]);
});

test('a dropped card moves at once, sends the row revision, is announced; a refused drop goes back and says why', async (t) => {
  let refuse = true;
  const rows = SAMPLE();
  const { h, push } = await openPage(t, { rows, answers: { ticketUpdate: (p) => {
    if (refuse) return { ok: false, error: { code: 'CMP-TEAM-0001', reason: 'team_ticket_write_failed' } };
    const r = rows.find((x) => x.number === p.number);
    Object.assign(r, { state: p.state, rev: 2, closed_at: AT });
    return { ok: true, ticket: whole({ ...r }) };
  } } });
  seg(h, 'teamTicketsView', 'board').click();
  await flush();
  assert.deepEqual(qa(h, '[data-tk-col]').map((el) => el.dataset.tkCol), ['todo', 'doing', 'review', 'done']);
  assert.equal(q(h, '.tk-card[data-n="9"]').getAttribute('draggable'), 'true');
  assert.match(q(h, '[data-tk-col="done"]').textContent, /1 won’t do, in the list/);
  await drag(h, 9, 'done');
  assert.deepEqual(h.sent('ticketUpdate')[0].payload, { team_id: OTHER, project_id: P1, number: 9, expected_rev: 1, state: 'done' });
  assert.ok(numbers(h, '[data-tk-col="todo"]').includes(9), 'the card is back');
  assert.match(q(h, '[data-tk-status]').textContent, /ticket/i);
  assert.equal(q(h, '[data-tk-live]').textContent, '');
  refuse = false;
  await drag(h, 9, 'done');
  assert.ok(numbers(h, '[data-tk-col="done"]').includes(9));
  assert.equal(q(h, '[data-tk-live]').textContent, 'Moved #9 to Done.');
  push({ kind: 'tickets_changed', project_id: P1, number: 9, rev: 2, change: 'moved' });
  await flush();
  assert.equal(h.sent('ticketGet').length, 0, 'the echo of a change made here is held already');
});

test('a row opens its ticket, and Back or Esc returns the focus to the row or the card', async (t) => {
  const { h } = await openPage(t);
  rowOf(h, 7).click();
  await flush();
  assert.match(q(h, '.tk-title').textContent, /Ticket number 7/);
  assert.equal(doc(h).activeElement, act(h, 'back'));
  act(h, 'back').click();
  await flush();
  assert.equal(doc(h).activeElement, rowOf(h, 7));
  seg(h, 'teamTicketsView', 'board').click();
  await flush();
  q(h, '.tk-card[data-n="4"]').click();
  await flush();
  doc(h).activeElement.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await flush();
  assert.equal(doc(h).activeElement, q(h, '.tk-card[data-n="4"]'));
  const esc = async (target) => { target.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await flush(); };
  for (const [at, leaves] of [['#teamTicket-state', true], ['#teamTicket-due', true], ['#teamTicket-state option', false], ['[data-tk-comment-field]', false]]) {
    if (!q(h, '#teamTicket-state')) { q(h, '.tk-card[data-n="4"]').click(); await flush(); }
    await esc(q(h, at));
    assert.equal(!q(h, '#teamTicket-state'), leaves, at);
  }
});

test('a reader sees the list with New ticket greyed and its reason, and cards that do not drag', async (t) => {
  const { h } = await openPage(t, { list: listAnswer({ tickets: true, projects: [project(P1, 'jenny-site', 'reader')] }) });
  const fresh = act(h, 'new');
  assert.equal(fresh.disabled, true);
  assert.equal(fresh.getAttribute('title'), 'Only writers can change a ticket. You can comment.');
  seg(h, 'teamTicketsView', 'board').click();
  await flush();
  assert.equal(q(h, '.tk-card[data-n="9"]').getAttribute('draggable'), 'false');
});

test('an older host, and tickets turned off, grey the Tickets switch and My tickets with the reason', async (t) => {
  for (const [over, reason] of [[{}, 'This team’s host needs a newer Jenny for tickets.'], [{ tickets: false }, 'Tickets are turned off on this host.']]) {
    await t.test(reason, async (inner) => {
      const { h } = await openPage(inner, { list: listAnswer(over), tickets: false });
      const option = seg(h, 'teamProjectView', 'tickets');
      assert.equal(option.disabled, true);
      assert.equal(option.getAttribute('title'), reason);
      const mine = h.view.q('[data-team-tab-action="tickets-mine"]');
      assert.equal(mine.disabled, true);
      assert.equal(mine.getAttribute('title'), reason);
      assert.equal(h.sent('ticketsList').length + h.sent('ticketsMine').length, 0);
    });
  }
});

test('My tickets counts the rows with news, groups them with their project, and opens a ticket in place', async (t) => {
  const news = { change: 'commented', by: MAYA };
  const rows = SAMPLE();
  const mine = [{ ...row(3, { state: 'doing', assignee: DOT, news }), project_id: P1 }, { ...row(9, { assignee: DOT }), project_id: P1 },
    { ...row(4, { state: 'review', assignee: MAYA, following: true, news }), project_id: P1 }];
  const { h, push } = await openPage(t, { rows, answers: { ticketsMine: () => ({ ok: true, tickets: mine.map((r) => ({ ...r })), partial: false }) }, tickets: false });
  const rail = () => h.view.q('[data-team-tab-action="tickets-mine"]');
  assert.equal(rail().querySelector('.team-count').textContent, '2');
  assert.equal(rail().getAttribute('aria-label'), 'My tickets, 2 with news');
  mine[1].news = news;
  await elapse(2000, () => push({ kind: 'tickets_changed', project_id: P1, number: 9, rev: 2, change: 'commented' }));
  assert.equal(rail().querySelector('.team-count').textContent, '3');
  assert.equal(h.sent('ticketsMine').length, 2);
  rail().click();
  await flush();
  assert.equal(rail().getAttribute('aria-current'), 'true');
  assert.deepEqual(groups(h), ['doing', 'todo', 'following']);
  assert.deepEqual(numbers(h, '[data-tk-group="following"]'), [4]);
  assert.match(rowOf(h, 3).querySelector('.team-row__note').textContent, /jenny-site/);
  assert.match(region(h).textContent, /Each ticket is shared with the members of its project\. The host can read them\./);
  rowOf(h, 3).click();
  await flush();
  assert.equal(act(h, 'back').textContent, '‹ My tickets');
  act(h, 'back').click();
  await flush();
  assert.equal(doc(h).activeElement, rowOf(h, 3));
});

test('a ticket open from My tickets is read again when the team is back, for what was missed meanwhile', async (t) => {
  const rows = SAMPLE();
  const { h } = await openPage(t, { rows, answers: { ticketsMine: { ok: true, tickets: [{ ...row(3, { state: 'doing', assignee: DOT }), project_id: P1 }], partial: false } }, tickets: false });
  h.view.q('[data-team-tab-action="tickets-mine"]').click();
  await flush();
  rowOf(h, 3).click();
  await flush();
  assert.deepEqual(listReads(h), ['wont'], 'the labels come with one small page, not with every open ticket');
  h.listeners.state({ teams: [memberTeam({ state: 'reconnecting' })] });
  await flush();
  Object.assign(rows[0], { title: 'Renamed meanwhile', rev: 2 });
  h.listeners.state({ teams: [memberTeam()] });
  await flush();
  assert.match(q(h, '.tk-title').textContent, /Renamed meanwhile/);
});

test('a hostile title and label are shown as text', async (t) => {
  const bad = '<img src=x onerror=alert(1)>';
  const { h } = await openPage(t, { rows: [row(5, { title: bad, label: '<b>"x"</b>' })] });
  assert.equal(qa(h, 'img, b').length, 0);
  assert.equal(rowOf(h, 5).querySelector('.team-row__name').textContent, bad);
  assert.equal(rowOf(h, 5).querySelector('.team-row__note').textContent, '<b>"x"</b>');
  seg(h, 'teamTicketsView', 'board').click();
  await flush();
  assert.equal(qa(h, 'img, b').length, 0);
  assert.equal(q(h, '.tk-card__title').textContent, bad);
});

// Seen in the browser check: a later display rule of the same weight showed the list under an open ticket.
test('the stylesheet hides a hidden part of the view', () => {
  const { assertDeclares, loadCascade } = require('./helpers/css-cascade');
  const css = loadCascade();
  const sheet = { sheet: 'styles/team-tickets.css' };
  assertDeclares(css, '.team-page__inner--tickets [hidden]', { display: 'none' }, sheet);
  assertDeclares(css, '.team-page__inner--tickets [data-tk-part="listing"]:not([hidden])', { display: 'flex' }, sheet);
  assert.throws(() => assertDeclares(css, '.team-page__inner--tickets [data-tk-part="listing"]', { display: 'flex' }, sheet));
});
