'use strict';

// The calendar on the phone (row 277, Wave 5): one week of the PC's own days, and the sheet for one event.
// new-test-file: a new screen with its own fake transport; no earlier test file covers it.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { jt } = require('../../renderer/remote/remote-i18n');
const { createCalendarView } = require('../../renderer/remote/views/calendar-view');

const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const refusal = (reason, detail) => Object.assign(new Error(reason), { reason, detail });
const refuse = (reason, detail) => () => { throw refusal(reason, detail); };

const event = (over) => {
  const made = {
    event_id: 'e1', title: 'Dentist', start: '2026-12-23T09:00', end: '2026-12-23T09:15', all_day: false, notes: '', category: 'default', repeats: 'none', changed_at: 'then', ...over,
  };
  return { first_start: made.start, first_end: made.end, ...made };
};
const STANDUP = event({
  event_id: 'e2', title: 'Standup', start: '2026-12-22T09:30', end: '2026-12-22T09:45', repeats: 'daily', notes: 'Bring coffee', category: 'work',
  first_start: '2026-12-01T09:30', first_end: '2026-12-01T09:45',
});
// 2026-12-23 is a Wednesday; its week runs from Monday the 21st.
const listed = (over) => ({
  events: [
    STANDUP,
    event(),
    event({ event_id: '', title: '<b>Holiday</b>', start: '2026-12-23T00:00', end: '2026-12-25T00:00', all_day: true, notes: 'Closed' }),
  ],
  more: false,
  today: '2026-12-23',
  categories: [{ id: 'default', label: 'Default' }, { id: 'work', label: 'Work' }],
  not_loaded: [],
  ...over,
});

async function open(t, { answer = listed(), handlers = {} } = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div class="rp-shell"><div id="head"></div><div id="host"></div></div></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const calls = [];
  const headers = [];
  const pc = { answer };
  const transport = {
    async command(operation, params) {
      calls.push({ operation, params });
      if (handlers[operation]) return handlers[operation](params, pc);
      if (operation === 'calendar.list') return JSON.parse(JSON.stringify(pc.answer));
      return { saved: true };
    },
  };
  const nav = {
    setHeader: (header) => {
      headers.push(header);
      doc.getElementById('head').replaceChildren(...(header.trailing ? [header.trailing] : []));
    },
  };
  const view = createCalendarView({ transport, nav, jt, state: {} });
  view.mount(doc.getElementById('host'), {});
  t.after(() => view.unmount());
  await settle();
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const key = (name) => all('[data-key]').find((node) => node.getAttribute('data-key') === name);
  const tap = async (name) => {
    const node = key(name);
    assert.ok(node, `a control ${name}`);
    node.click();
    await settle();
  };
  const sheets = () => all('[data-role="sheet"]').filter((node) => !node.parentElement.hasAttribute('data-leaving'));
  const sheet = () => sheets().at(-1) || null;
  const said = () => sheet().querySelector('[role="status"]').textContent;
  const sent = (operation) => calls.filter((call) => call.operation === operation).map((call) => call.params);
  const type = (name, value) => {
    const control = key(name);
    assert.ok(control, `a field ${name}`);
    control.value = value;
    control.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    return control;
  };
  const value = (name) => key(name).value;
  const heads = () => all('#host .rp-subhead').map((node) => node.textContent);
  const rows = () => all('#host .rp-event').map((row) => [
    row.querySelector('.rp-event__time').textContent, row.querySelector('.rp-set__t').textContent, row.querySelector('.rp-set__v').textContent,
  ]);
  const row = (title) => all('#host .rp-event').find((node) => node.querySelector('.rp-set__t').textContent === title);
  const press = async (title) => { row(title).click(); await settle(); };
  return { doc, q, all, key, tap, sheet, sheets, said, sent, type, value, heads, rows, press, pc, headers };
}

const day = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

test('the week of the PC’s day: each day, all-day ones first then by time, words stay text', async (t) => {
  const now = new Date();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7), 12);
  const shifted = (days) => day(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + days, 12));
  const page = await open(t);
  // The PC's day is not known yet, so three weeks around the phone's own are asked for.
  assert.deepEqual(page.sent('calendar.list'), [{ start: shifted(-7), end: shifted(13) }]);
  assert.equal(page.headers.at(-1).title, 'Calendar');
  assert.equal(page.headers.at(-1).trailing.getAttribute('aria-label'), 'New event');
  assert.deepEqual(page.heads(), ['Mon 21', 'Tue 22', 'Wed 23, today', 'Thu 24', 'Fri 25', 'Sat 26', 'Sun 27']);
  assert.match(page.q('.rp-week__label').textContent, /21.*27/);
  const rows = page.rows();
  assert.deepEqual(rows.map((entry) => entry[1]), ['Standup', '<b>Holiday</b>', 'Dentist', '<b>Holiday</b>']);
  assert.equal(rows[0][2], 'Repeats');
  assert.equal(rows[1][0], 'All day');
  assert.match(rows[2][0], /^9:00.*–9:15/);
  assert.equal(rows[2][2], '');
  assert.equal(page.q('#host b'), null);
  assert.equal(page.key('today'), undefined);
  assert.doesNotMatch(page.q('#host').textContent, /only on your PC|Not loaded yet/);
});

test('a time over midnight says from and until; more and calendars not loaded are said last', async (t) => {
  const page = await open(t, {
    answer: listed({
      events: [event({ title: 'Night train', start: '2026-12-21T22:00', end: '2026-12-23T06:30' }), event({ title: 'Late', start: '2026-12-24T23:00', end: '2026-12-25T00:00' })],
      more: true,
      not_loaded: ['Work', '<i>Club</i>'],
    }),
  });
  const times = page.rows().map((entry) => entry.slice(0, 2));
  assert.equal(times.length, 4);
  assert.match(times[0][0], /^From 10:00/);
  assert.equal(times[1][0], 'All day');
  assert.match(times[2][0], /^Until 6:30/);
  assert.match(times[3][0], /^11:00.*–12:00/);
  assert.deepEqual(page.all('#host > .rp-body > div > .rp-note').slice(-2).map((node) => node.textContent), [
    'Some events are only on your PC.', 'Not loaded yet: Work, <i>Club</i>.',
  ]);
  assert.equal(page.q('#host i'), null);
});

test('the arrows read one week at a time, Today comes back, and an empty week is one quiet line', async (t) => {
  let fail = false;
  const page = await open(t, {
    handlers: {
      'calendar.list': (params, pc) => {
        if (fail) throw refusal('not_reachable', 'calendar');
        return JSON.parse(JSON.stringify(pc.answer));
      },
    },
  });
  await page.tap('later');
  assert.deepEqual(page.sent('calendar.list').at(-1), { start: '2026-12-28', end: '2027-01-03' });
  assert.match(page.q('.rp-week__label').textContent, /28.*3/);
  assert.deepEqual(page.heads(), []);
  assert.deepEqual(page.all('#host .rp-empty').map((node) => node.textContent), ['Nothing this week.']);
  await page.tap('today');
  assert.deepEqual(page.sent('calendar.list').at(-1), { start: '2026-12-21', end: '2026-12-27' });
  assert.equal(page.heads().length, 7);
  await page.tap('earlier');
  assert.deepEqual(page.sent('calendar.list').at(-1), { start: '2026-12-14', end: '2026-12-20' });
  assert.ok(page.key('today'));

  fail = true;
  const before = page.q('.rp-week__label').textContent;
  await page.tap('earlier');
  assert.equal(page.q('.rp-week__label').textContent, before, 'the week that was read stays');
  assert.match(page.q('#host [role="status"]').textContent, /Your PC could not do that/);
});

test('an event from a followed calendar shows its facts and no buttons of its own', async (t) => {
  const page = await open(t);
  await page.press('<b>Holiday</b>');
  assert.equal(page.sheet().querySelector('h2').textContent, '<b>Holiday</b>');
  assert.match(page.sheet().textContent, /23.*24.*All day/s);
  assert.match(page.sheet().textContent, /Closed/);
  assert.match(page.sheet().textContent, /From a calendar you follow\. Change it there\./);
  assert.deepEqual([...page.sheet().querySelectorAll('button')].map((node) => node.getAttribute('data-action')), ['sheet-close']);
});

test('a new event: moving the start moves the end, an end before the start cannot be saved, and it is sent once', async (t) => {
  let answer = refuse('invalid_request', 'calendar_full');
  const page = await open(t, { handlers: { 'calendar.create': () => answer() } });
  await page.tap('new-event');
  assert.equal(page.sheet().querySelector('h2').textContent, 'New event');
  assert.deepEqual(['event-start-date', 'event-start-time', 'event-end-date', 'event-end-time'].map(page.value), ['2026-12-23', '09:00', '2026-12-23', '10:00']);
  assert.equal(page.key('event-save').disabled, true, 'no title yet');
  assert.equal(page.key('event-delete'), undefined);
  page.type('event-title', '  Lunch  ');
  page.type('event-start-time', '23:30');
  assert.deepEqual([page.value('event-end-date'), page.value('event-end-time')], ['2026-12-24', '00:30']);
  page.type('event-start-date', '2026-12-31');
  assert.deepEqual([page.value('event-end-date'), page.value('event-end-time')], ['2027-01-01', '00:30']);
  page.type('event-start-date', '');
  assert.equal(page.key('event-save').disabled, true);
  page.type('event-start-date', '2026-12-28');
  assert.deepEqual([page.value('event-end-date'), page.value('event-end-time')], ['2026-12-29', '00:30']);
  page.type('event-end-date', '2026-12-27');
  assert.equal(page.key('event-save').disabled, true);
  assert.match(page.sheet().textContent, /It ends before it starts\./);
  page.type('event-end-date', '2026-12-29');
  assert.doesNotMatch(page.sheet().textContent, /It ends before it starts\./);
  page.type('event-notes', 'Table for two');

  await page.tap('event-repeats');
  await page.tap('repeats:weekly');
  assert.equal(page.key('event-repeats').querySelector('.rp-set__v').textContent, 'Weekly');
  await page.tap('event-category');
  await page.tap('category:work');
  assert.equal(page.key('event-category').querySelector('.rp-set__v').textContent, 'Work');

  const params = {
    title: 'Lunch', start: '2026-12-28T23:30', end: '2026-12-29T00:30', all_day: false, notes: 'Table for two', repeats: 'weekly', category: 'work',
  };
  await page.tap('event-save');
  assert.deepEqual(page.sent('calendar.create'), [params]);
  assert.equal(page.said(), 'The calendar is full. Delete an event first.');
  assert.equal(page.value('event-title'), '  Lunch  ');
  answer = refuse('invalid_request', 'bad_event');
  await page.tap('event-save');
  assert.equal(page.said(), 'Check the days and times.');

  let done;
  answer = () => new Promise((resolve) => { done = resolve; });
  page.key('event-save').click();
  page.key('event-save').click();
  await settle();
  assert.equal(page.sent('calendar.create').length, 3);
  const reads = page.sent('calendar.list').length;
  done({ saved: true });
  await settle();
  assert.equal(page.sheet(), null);
  assert.equal(page.sent('calendar.list').length, reads + 1);
  assert.deepEqual(page.sent('calendar.list').at(-1), { start: '2026-12-21', end: '2026-12-27' });
});

test('all day greys the times and is sent as whole days, the end after the last one', async (t) => {
  const page = await open(t);
  await page.tap('new-event');
  page.type('event-title', 'Trip');
  await page.tap('event-all-day');
  assert.equal(page.key('event-all-day').getAttribute('aria-checked'), 'true');
  assert.equal(page.key('event-start-time').disabled, true);
  assert.equal(page.key('event-end-time').disabled, true);
  assert.match(page.sheet().textContent, /An all-day event has no times\./);
  page.type('event-end-date', '2026-12-24');
  await page.tap('event-save');
  assert.deepEqual(page.sent('calendar.create'), [{
    title: 'Trip', start: '2026-12-23T00:00', end: '2026-12-25T00:00', all_day: true, notes: '', repeats: 'none', category: 'default',
  }]);
});

test('one that does not repeat opens at once; Save is off until something differs', async (t) => {
  const page = await open(t);
  await page.press('Dentist');
  assert.equal(page.sheet().querySelector('h2').textContent, 'Edit event');
  assert.equal(page.key('event-save').disabled, true);
  page.type('event-start-time', '14:00');
  assert.equal(page.value('event-end-time'), '14:15');
  await page.tap('event-save');
  assert.deepEqual(page.sent('calendar.update'), [{
    event_id: 'e1', seen_at: 'then', title: 'Dentist', start: '2026-12-23T14:00', end: '2026-12-23T14:15', all_day: false, notes: '', repeats: 'none', category: 'default',
  }]);
  assert.equal(page.sheet(), null);
});

test('only this time: the changed fields with `only`, never how it repeats', async (t) => {
  const page = await open(t);
  await page.press('Standup');
  assert.deepEqual([...page.sheet().querySelectorAll('.rp-opt')].map((node) => node.textContent), ['Only this time', 'Every time']);
  await page.tap('only');
  assert.equal(page.sheets().length, 1);
  assert.deepEqual([page.value('event-start-date'), page.value('event-start-time')], ['2026-12-22', '09:30']);
  assert.equal(page.key('event-repeats').disabled, true);
  assert.match(page.key('event-repeats').textContent, /Change every time to set this\./);
  assert.equal(page.key('event-save').disabled, true);
  assert.equal(page.key('event-delete').disabled, true, 'one time alone cannot be deleted');
  assert.match(page.sheet().textContent, /To delete it, choose Every time\./);
  page.type('event-title', 'Short standup');
  await page.tap('event-save');
  assert.deepEqual(page.sent('calendar.update'), [{
    event_id: 'e2', seen_at: 'then', title: 'Short standup', start: '2026-12-22T09:30', end: '2026-12-22T09:45', only: '2026-12-22T09:30',
  }]);

  await page.press('Standup');
  await page.tap('only');
  page.type('event-notes', 'Bring tea');
  await page.tap('event-save');
  assert.deepEqual(page.sent('calendar.update').at(-1), {
    event_id: 'e2', seen_at: 'then', title: 'Standup', start: '2026-12-22T09:30', end: '2026-12-22T09:45', notes: 'Bring tea', only: '2026-12-22T09:30',
  });
});

test('every time starts from where it first began', async (t) => {
  const page = await open(t);
  await page.press('Standup');
  await page.tap('every');
  assert.deepEqual([page.value('event-start-date'), page.value('event-end-time')], ['2026-12-01', '09:45']);
  assert.equal(page.key('event-repeats').disabled, false);
  page.type('event-title', 'Daily standup');
  await page.tap('event-save');
  assert.deepEqual(page.sent('calendar.update'), [{
    event_id: 'e2', seen_at: 'then', title: 'Daily standup', start: '2026-12-01T09:30', end: '2026-12-01T09:45', all_day: false, notes: 'Bring coffee', repeats: 'daily', category: 'work',
  }]);
});

test('Delete is asked once; for one that repeats it says every time goes', async (t) => {
  let answer = refuse('not_reachable', 'calendar');
  const page = await open(t, { handlers: { 'calendar.delete': () => answer() } });
  await page.press('Dentist');
  await page.tap('event-delete');
  assert.equal(page.sheet().querySelector('h2').textContent, 'Delete Dentist?');
  assert.doesNotMatch(page.sheet().textContent, /Every time of it goes/);
  await page.tap('event-keep');
  assert.deepEqual(page.sent('calendar.delete'), []);
  await page.sheet().querySelector('[data-action="sheet-close"]').click();

  await page.press('Standup');
  await page.tap('every');
  await page.tap('event-delete');
  assert.match(page.sheet().textContent, /Every time of it goes\./);
  await page.tap('event-delete-yes');
  assert.equal(page.said(), 'Your PC could not do that. Try again.');
  assert.equal(page.sheets().length, 2);
  answer = () => ({ saved: true });
  await page.tap('event-delete-yes');
  assert.deepEqual(page.sent('calendar.delete'), [{ event_id: 'e2' }, { event_id: 'e2' }]);
  assert.equal(page.sheets().length, 0);
});
