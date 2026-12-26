'use strict';

// The phone's Schedules screen and its editor (row 277, G13).
// new-test-file: a new screen with its own fake transport; no earlier test file covers it.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { jt } = require('../../renderer/remote/remote-i18n');
const { createSchedulesView } = require('../../renderer/remote/views/schedules-view');

const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const refuse = (reason, detail) => () => { throw Object.assign(new Error(reason), { reason, detail }); };

const clock = (hours, minutes) => new Date(2000, 0, 1, hours, minutes).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const weekday = (day, width = 'short') => new Intl.DateTimeFormat(undefined, { weekday: width }).format(new Date(2024, 0, 1 + ((day + 6) % 7)));
// The PC's day, which need not be this machine's.
const TODAY = '2026-11-02';

const row = (over) => ({
  id: 'r1', kind: 'reminder', label: 'Water', words: '', cadence: { type: 'daily_at', daily_at: '08:00', weekdays: [1, 2, 3, 4, 5] }, on: true, next_at: '', held: '', ...over,
});
const REMINDER = row({ next_at: '2026-11-03T08:00' });
const CHECK = row({
  id: 'c1', kind: 'check', label: 'Inbox', words: 'Look at the inbox.', cadence: { type: 'interval_minutes', interval_minutes: 90 }, on: false,
});
const HELD = row({
  id: 'c2', kind: 'check', label: '<img src=x onerror=1>', words: 'Tidy up.', cadence: { type: 'daily_at', daily_at: '09:30', weekdays: [] }, held: 'model_too_small',
});

async function screen(t, { schedules = [REMINDER, CHECK, HELD], canAddCheck = true, handlers = {} } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const calls = [];
  const transport = {
    async command(operation, params) {
      calls.push({ operation, params });
      if (handlers[operation]) return handlers[operation](params);
      return operation === 'schedules.list' ? { today: TODAY, schedules, can_add_check: canAddCheck } : { done: true };
    },
  };
  const view = createSchedulesView({ transport, nav: {}, jt, state: {} });
  view.mount(doc.getElementById('host'));
  t.after(() => view.unmount());
  await settle();
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const key = (name) => q(`[data-key="${name}"]`);
  const sheet = () => all('[data-role="sheet"]').find((node) => !node.closest('[data-leaving]')) || null;
  const tap = async (name) => { key(name).click(); await settle(); };
  const type = (name, value) => {
    key(name).value = value;
    key(name).dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  const sent = (operation) => calls.filter((call) => call.operation === operation).map((call) => call.params);
  const changes = () => calls.filter((call) => call.operation !== 'schedules.list');
  return { doc, q, all, key, sheet, tap, type, sent, changes };
}

test('held checks come first, then Jenny’s checks and reminders, each with its cadence, next time and a named switch', async (t) => {
  const page = await screen(t);
  assert.deepEqual(page.all('.rp-subhead').map((node) => node.textContent), ['Waiting for you', 'Jenny does', 'Reminders']);
  assert.deepEqual(page.all('[data-key^="open-"]').map((node) => node.getAttribute('data-key')), ['open-c2', 'open-c1', 'open-r1']);
  assert.equal(page.key('open-r1').querySelector('.rp-set__note').textContent, `Weekdays at ${clock(8, 0)} · next tomorrow at ${clock(8, 0)}`);
  assert.equal(page.key('open-c1').querySelector('.rp-set__note').textContent, 'Every 90 minutes');
  assert.equal(page.key('open-c2').querySelector('.rp-set__note').textContent, `Every day at ${clock(9, 30)}`);
  assert.deepEqual(['on-r1', 'on-c1'].map((name) => [page.key(name).getAttribute('role'), page.key(name).getAttribute('aria-label'), page.key(name).getAttribute('aria-checked')]),
    [['switch', 'Water', 'true'], ['switch', 'Inbox', 'false']]);
  assert.match(page.key('open-c2').textContent, /<img src=x onerror=1>/);
  assert.equal(page.q('img'), null);
  assert.equal(page.key('new-check').disabled, false);
});

test('other day sets and intervals are said in words', async (t) => {
  const daily = (id, weekdays) => row({ id, cadence: { type: 'daily_at', daily_at: '07:00', weekdays } });
  const every = (id, minutes) => row({ id, cadence: { type: 'interval_minutes', interval_minutes: minutes } });
  const page = await screen(t, {
    schedules: [daily('a', [0, 6]), daily('b', [0, 3, 1]), every('c', 60), every('d', 240), every('e', 1440), every('f', 10080),
      row({ id: 'g', cadence: { type: 'once_at', once_at: '2027-01-05T07:00' } })],
  });
  const note = (id) => page.key(`open-${id}`).querySelector('.rp-set__note').textContent;
  assert.equal(note('a'), `Weekends at ${clock(7, 0)}`);
  assert.equal(note('b'), `${weekday(1)}, ${weekday(3)}, ${weekday(0)} at ${clock(7, 0)}`);
  assert.deepEqual(['c', 'd', 'e', 'f'].map(note), ['Every hour', 'Every 4 hours', 'Every day', 'Every week']);
  const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }).format(new Date(2027, 0, 5));
  assert.equal(note('g'), `Once on ${day} at ${clock(7, 0)}`);
});

test('nothing scheduled, and checks off on the PC: the new check and the check switches are greyed', async (t) => {
  const empty = await screen(t, { schedules: [], canAddCheck: false });
  assert.match(empty.q('#host').textContent, /Nothing is scheduled\./);
  assert.equal(empty.key('new-reminder').disabled, false);
  assert.equal(empty.key('new-check').disabled, true);
  assert.match(empty.key('new-check').textContent, /Jenny's own checks are off on your PC\./);

  const page = await screen(t, { canAddCheck: false });
  assert.equal(page.key('on-c1').disabled, true);
  assert.equal(page.key('on-r1').disabled, false);
  await page.tap('open-c1');
  page.type('schedule-name', 'Mail');
  assert.equal(page.key('schedule-save').disabled, true);
  assert.match(page.sheet().textContent, /Jenny's own checks are off on your PC\./);
});

test('a switch sends one change for a double tap and moves only when the PC has answered; a refusal is said', async (t) => {
  let answer;
  let schedules = [REMINDER];
  const page = await screen(t, {
    handlers: {
      'schedules.list': () => ({ schedules, can_add_check: true }),
      'schedules.update': () => new Promise((resolve, reject) => { answer = { resolve, reject }; }),
    },
  });
  await page.tap('on-r1');
  await page.tap('on-r1');
  assert.deepEqual(page.sent('schedules.update'), [{ id: 'r1', on: false }]);
  assert.deepEqual([page.key('on-r1').getAttribute('aria-checked'), page.key('on-r1').getAttribute('aria-busy')], ['true', 'true']);
  answer.reject(Object.assign(new Error('x'), { reason: 'invalid_request', detail: 'too_many_schedules' }));
  await settle();
  assert.deepEqual([page.key('on-r1').getAttribute('aria-checked'), page.key('on-r1').hasAttribute('aria-busy')], ['true', false]);
  assert.match(page.q('[data-role="notice"]').textContent, /There is room for 50 schedules\. Delete one first\./);

  await page.tap('on-r1');
  schedules = [{ ...REMINDER, on: false, next_at: '' }];
  answer.resolve({ schedule: schedules[0] });
  await settle();
  assert.equal(page.key('on-r1').getAttribute('aria-checked'), 'false');
});

test('a new reminder: Save waits for a name, a date and a time, sends once and closes the sheet', async (t) => {
  let done;
  const page = await screen(t, { handlers: { 'schedules.create': () => new Promise((resolve) => { done = resolve; }) } });
  await page.tap('new-reminder');
  const save = page.key('schedule-save');
  assert.equal(save.disabled, true);
  assert.deepEqual([page.key('schedule-date').type, page.key('schedule-time').type], ['date', 'time']);
  assert.equal(page.key('schedule-at').closest('[hidden]') !== null, true);
  page.type('schedule-name', '  Call home  ');
  page.type('schedule-date', '2027-01-05');
  assert.equal(save.disabled, true);
  page.type('schedule-time', '18:30');
  assert.equal(save.disabled, false);
  await page.tap('schedule-save');
  await page.tap('schedule-save');
  assert.deepEqual(page.sent('schedules.create'), [{ kind: 'reminder', label: 'Call home', words: '', cadence: { type: 'once_at', once_at: '2027-01-05T18:30' } }]);
  assert.ok(page.sheet());
  done({ schedule: REMINDER });
  await settle();
  assert.equal(page.sheet(), null);
});

test('a new check needs words; days start on Monday and intervals under 30 minutes are left out', async (t) => {
  const page = await screen(t);
  await page.tap('new-check');
  page.type('schedule-name', 'Look');
  await page.tap('mode-daily_at');
  page.type('schedule-at', '07:15');
  assert.equal(page.key('schedule-save').disabled, true);
  page.type('schedule-words', 'Check the news.');
  assert.equal(page.key('schedule-save').disabled, false);
  const days = page.all('[data-key^="day-"]');
  assert.deepEqual(days.map((node) => node.textContent), [1, 2, 3, 4, 5, 6, 0].map((day) => weekday(day)));
  assert.equal(days[0].getAttribute('aria-label'), weekday(1, 'long'));
  assert.match(page.sheet().textContent, /No day pressed means every day\./);
  await page.tap('day-3');
  await page.tap('day-1');
  assert.deepEqual([page.key('day-1').getAttribute('aria-pressed'), page.key('day-2').getAttribute('aria-pressed')], ['true', 'false']);

  await page.tap('mode-interval_minutes');
  assert.equal(page.key('schedule-save').disabled, true);
  assert.deepEqual(page.all('[data-key^="every-"]').map((node) => node.textContent),
    ['Every 30 minutes', 'Every hour', 'Every 2 hours', 'Every 4 hours', 'Every 8 hours', 'Every 12 hours', 'Every day', 'Every week']);
  await page.tap('mode-daily_at');
  await page.tap('schedule-save');
  assert.deepEqual(page.sent('schedules.create'), [{ kind: 'check', label: 'Look', words: 'Check the news.', cadence: { type: 'daily_at', daily_at: '07:15', weekdays: [1, 3] } }]);
});

test('an existing one sends only what changed, keeps its own interval, and stays open on a refusal', async (t) => {
  let answer = refuse('invalid_request', 'bad_schedule');
  const page = await screen(t, { handlers: { 'schedules.update': () => answer() } });
  await page.tap('open-c1');
  const save = page.key('schedule-save');
  assert.equal(save.disabled, true);
  assert.equal(page.key('every-90').getAttribute('aria-pressed'), 'true');
  await page.tap('every-60');
  assert.equal(save.disabled, false);
  assert.ok(page.key('every-90'));
  await page.tap('every-90');
  assert.equal(save.disabled, true);
  page.type('schedule-name', 'Mail');
  await page.tap('schedule-save');
  assert.deepEqual(page.sent('schedules.update'), [{ id: 'c1', label: 'Mail' }]);
  assert.match(page.sheet().textContent, /That time has passed or is not valid\./);
  assert.equal(page.key('schedule-name').value, 'Mail');
  answer = refuse('invalid_request', 'checks_off');
  await page.tap('schedule-save');
  assert.match(page.sheet().textContent, /Jenny's own checks are off on your PC\./);
  answer = () => ({ schedule: CHECK });
  page.type('schedule-name', 'Inbox');
  await page.tap('every-240');
  await page.tap('schedule-save');
  assert.deepEqual(page.sent('schedules.update')[2], { id: 'c1', cadence: { type: 'interval_minutes', interval_minutes: 240 } });
  assert.equal(page.sheet(), null);
});

test('Delete asks once more in the same sheet', async (t) => {
  const page = await screen(t);
  await page.tap('open-r1');
  assert.equal(page.key('schedule-save').disabled, true);
  await page.tap('schedule-delete');
  assert.match(page.sheet().textContent, /Delete it\?/);
  await page.tap('schedule-keep');
  assert.equal(page.key('schedule-delete-yes').closest('[hidden]') !== null, true);
  assert.deepEqual(page.changes(), []);
  await page.tap('schedule-delete');
  await page.tap('schedule-delete-yes');
  assert.deepEqual(page.sent('schedules.delete'), [{ id: 'r1' }]);
  assert.equal(page.sheet(), null);
});

test('a held check says why it waits and can be run, skipped or edited', async (t) => {
  let answer = refuse('invalid_request', 'still_waiting');
  const page = await screen(t, { handlers: { 'schedules.run_held': () => answer(), 'schedules.skip_held': () => answer() } });
  await page.tap('open-c2');
  assert.match(page.sheet().textContent, /The model in use is too small for this check\./);
  page.key('held-run').click();
  await page.tap('held-run');
  assert.deepEqual(page.sent('schedules.run_held'), [{ id: 'c2' }]);
  assert.match(page.sheet().textContent, /Jenny still cannot run it\. She keeps it\./);
  answer = refuse('invalid_request', 'not_held');
  await page.tap('held-skip');
  assert.match(page.sheet().textContent, /It is not waiting any more\./);
  assert.ok(page.sent('schedules.list').length > 1, 'the list is read again after a refusal');
  answer = () => ({ done: true });
  await page.tap('held-skip');
  assert.deepEqual(page.sent('schedules.skip_held'), [{ id: 'c2' }, { id: 'c2' }]);
  assert.equal(page.sheet(), null);

  await page.tap('open-c2');
  await page.tap('held-edit');
  assert.equal(page.key('schedule-words').value, 'Tidy up.');
  assert.equal(page.sheet().querySelector('img'), null);
});
