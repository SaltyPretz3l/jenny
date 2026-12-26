'use strict';

// Memory and usage on the phone (row 277, G24): what is drawn, what each change sends and what a refusal leaves behind.
// new-test-file: two new screens with their own fake transport; no earlier test file covers them.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { jt } = require('../../renderer/remote/remote-i18n');
const { createMemoryView } = require('../../renderer/remote/views/memory-view');
const { createUsageView } = require('../../renderer/remote/views/usage-view');

const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const refuse = (reason, detail) => () => { throw Object.assign(new Error(reason), { reason, detail }); };
const clone = (value) => JSON.parse(JSON.stringify(value));

async function open(t, create, answers) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div class="rp-shell"><div id="host"></div></div></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const calls = [];
  const headers = [];
  const transport = {
    async command(operation, params) {
      calls.push({ operation, params });
      return clone(await answers[operation](params));
    },
  };
  const view = create({ transport, nav: { setHeader: (header) => headers.push(header) }, jt, state: {} });
  view.mount(doc.getElementById('host'));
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
  const sheet = () => q('[data-role="sheet"]:not([data-leaving] *)');
  const said = () => sheet().querySelector('[role="status"]').textContent;
  const sent = (operation) => calls.filter((call) => call.operation === operation).map((call) => call.params);
  const type = (input, value) => {
    input.value = value;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  const texts = (selector) => all(selector).map((node) => node.textContent);
  return { doc, q, all, key, tap, sheet, said, sent, type, texts, calls, headers };
}

/* ---- memory ---- */

const memory = (over) => ({
  memory_id: 1, project_id: 'project_general', project_name: 'General', text: 'Likes short answers', kind: 'preference', revision: 2,
  updated_at: '2026-12-01T10:00:00Z', always_on: false, ...over,
});
const waiting = (over) => ({
  project_id: 'project_garden', project_name: 'Garden', text: 'Waters on Mondays', kind: 'routine', session_id: 's1', fingerprint: 'a'.repeat(64), ...over,
});

async function openMemory(t, { memories = [memory()], waiting: queue = [], more = false, available = true, handlers = {} } = {}) {
  const listed = { available, memories, waiting: queue, more };
  const page = await open(t, createMemoryView, { 'memory.list': () => listed, ...handlers });
  return { ...page, listed };
}

const toastOf = (page) => page.q('[data-role="toast"]');
const field = (page) => page.sheet().querySelector('.inv-text-field-control');
const track = (page) => page.sheet().querySelector('[role="switch"]');
const note = (page) => page.q('.rp-empty')?.textContent;

test('memory off on the PC is one quiet line, and nothing remembered says so', async (t) => {
  const off = await openMemory(t, { available: false, memories: [] });
  assert.equal(note(off), 'Memory is off on your PC.');
  assert.equal(off.all('.rp-card').length, 0);
  assert.deepEqual(off.headers, [{ title: 'Memory' }]);
  assert.deepEqual(off.sent('memory.list'), [{}]);

  const empty = await openMemory(t, { memories: [] });
  assert.equal(note(empty), 'Nothing is remembered yet.');
});

test('waiting ones come first, then each project newest first, everywhere before all of them, all of it as text', async (t) => {
  const page = await openMemory(t, {
    more: true,
    waiting: [waiting()],
    memories: [
      memory({ memory_id: 3, project_id: 'project_garden', project_name: '<b>Garden</b>', text: '<img src=x onerror=1>', updated_at: '2026-12-09T10:00:00Z' }),
      memory({ memory_id: 1, text: 'Older', updated_at: '2026-12-01T10:00:00Z' }),
      memory({ memory_id: 2, text: 'Newer', updated_at: '2026-12-05T10:00:00Z', always_on: true }),
    ],
  });
  assert.deepEqual(page.texts('.rp-subhead'), ['Waiting for you', 'Everywhere', '<b>Garden</b>']);
  assert.deepEqual(page.texts('.rp-clamp'), ['Waters on Mondays', 'Newer', 'Older', '<img src=x onerror=1>']);
  assert.deepEqual(page.texts('.rp-set__note'), ['Always in mind']);
  assert.equal(page.q('#host img'), null);
  assert.equal(page.q('#host b'), null);
  assert.equal(page.texts('.rp-hint').at(-1), 'Older ones are on your PC.');
  assert.equal(page.q('input'), null, 'eight or fewer need no find field');
});

test('more than eight memories get a find field that filters without a command and is never rebuilt', async (t) => {
  const many = Array.from({ length: 9 }, (_, i) => memory({ memory_id: i + 1, text: i === 4 ? 'Grows Tomatoes' : `Fact ${i}` }));
  const page = await openMemory(t, { memories: many, waiting: [waiting()] });
  const input = page.q('#host input');
  assert.ok(input);
  page.type(input, 'tomato');
  assert.deepEqual(page.texts('.rp-clamp'), ['Waters on Mondays', 'Grows Tomatoes']);
  page.type(input, 'nothing like it');
  assert.equal(note(page), 'Nothing matches.');
  assert.equal(page.q('#host input'), input);
  assert.equal(input.value, 'nothing like it');
  page.type(input, '');
  assert.equal(page.all('.rp-clamp').length, 10);
  assert.equal(page.calls.length, 1);
});

test('a waiting memory: the whole text, where it goes, and Keep sends once; a refusal keeps the sheet', async (t) => {
  let answer = refuse('invalid_request', 'memory_refused');
  const page = await openMemory(t, {
    waiting: [waiting({ text: 'Line one\n<i>two</i>' }), waiting({ project_id: 'project_general', session_id: 's2', fingerprint: 'b'.repeat(64) })],
    handlers: { 'memory.decide': () => answer() },
  });
  await page.tap(`waiting:s1:${'a'.repeat(64)}`);
  assert.equal(page.sheet().querySelector('.rp-memtext').textContent, 'Line one\n<i>two</i>');
  assert.equal(page.sheet().querySelector('i'), null);
  assert.match(page.sheet().textContent, /Kept in: Garden/);
  await page.tap('keep');
  assert.equal(page.said(), 'Your PC would not save that.');

  let done;
  answer = () => new Promise((resolve) => { done = resolve; });
  page.key('keep').click();
  page.key('keep').click();
  page.key('dont-keep').click();
  await settle();
  const params = { session_id: 's1', fingerprint: 'a'.repeat(64), project_id: 'project_garden', keep: true };
  assert.deepEqual(page.sent('memory.decide'), [params, params]);
  page.listed.waiting.shift();
  done({ done: true, change_id: '' });
  await settle();
  assert.equal(page.sheet(), null);
  assert.equal(page.key(`waiting:s1:${'a'.repeat(64)}`), undefined);

  answer = () => ({ done: true, change_id: '' });
  await page.tap(`waiting:s2:${'b'.repeat(64)}`);
  assert.match(page.sheet().textContent, /Kept in: Everywhere/);
  await page.tap('dont-keep');
  assert.equal(page.sent('memory.decide').at(-1).keep, false);
  assert.equal(page.sheet(), null);
});

test('Save waits for a change, keeps the typed text on a refusal, and offers Undo once saved', async (t) => {
  let answer = refuse('stale_approval', 'memory_changed');
  const page = await openMemory(t, {
    handlers: {
      'memory.update': () => answer(),
      'memory.undo': () => ({ done: true, change_id: '' }),
    },
  });
  await page.tap('memory:project_general:1');
  assert.equal(field(page).value, 'Likes short answers');
  assert.equal(field(page).getAttribute('maxlength'), '400');
  assert.equal(page.key('save').disabled, true);
  page.type(field(page), '   ');
  assert.equal(page.key('save').disabled, true);
  page.type(field(page), 'Likes long answers');
  assert.equal(page.key('save').disabled, false);

  // It changed on the PC meanwhile: said, kept as typed, and read again.
  page.listed.memories[0].revision = 7;
  await page.tap('save');
  assert.equal(page.said(), 'It changed since you opened it. Look again and try once more.');
  assert.equal(field(page).value, 'Likes long answers');
  assert.equal(page.sent('memory.list').length, 2);

  let done;
  answer = () => new Promise((resolve) => { done = resolve; });
  page.key('save').click();
  page.key('save').click();
  await settle();
  const base = { memory_id: 1, project_id: 'project_general', text: 'Likes long answers' };
  assert.deepEqual(page.sent('memory.update'), [{ ...base, revision: 2 }, { ...base, revision: 7 }]);
  done({ done: true, change_id: 'op-1' });
  await settle();
  assert.equal(page.sheet(), null);
  assert.equal(toastOf(page).querySelector('span').textContent, 'Saved.');
  toastOf(page).querySelector('button').click();
  await settle();
  assert.deepEqual(page.sent('memory.undo'), [{ change_id: 'op-1', project_id: 'project_general' }]);
});

test('a field nobody typed in follows the PC after a new read, so Save never puts old words back', async (t) => {
  const page = await openMemory(t, { handlers: { 'memory.update': refuse('stale_approval', 'memory_changed') } });
  await page.tap('memory:project_general:1');
  Object.assign(page.listed.memories[0], { text: 'Changed on the PC', revision: 3 });
  track(page).click();
  await settle();
  assert.equal(page.said(), 'It changed since you opened it. Look again and try once more.');
  assert.equal(field(page).value, 'Changed on the PC');
  assert.equal(page.key('save').disabled, true);
});

test('the switch sends at once, moves only once the PC answered, and the next change has the new revision', async (t) => {
  let done;
  const page = await openMemory(t, {
    handlers: {
      'memory.update': () => new Promise((resolve) => { done = resolve; }),
      'memory.forget': () => ({ done: true, change_id: '' }),
    },
  });
  await page.tap('memory:project_general:1');
  assert.match(page.sheet().textContent, /Jenny keeps it in mind in every chat\./);
  page.type(field(page), 'Half typed');
  track(page).click();
  track(page).click();
  await settle();
  assert.equal(track(page).getAttribute('aria-checked'), 'false');
  assert.deepEqual(page.sent('memory.update'), [{ memory_id: 1, project_id: 'project_general', revision: 2, always_on: true }]);
  Object.assign(page.listed.memories[0], { always_on: true, revision: 3 });
  done({ done: true, change_id: 'op-2' });
  await settle();
  assert.equal(track(page).getAttribute('aria-checked'), 'true');
  assert.equal(field(page).value, 'Half typed', 'the sheet stays, with what was typed');
  assert.equal(toastOf(page), null);

  await page.tap('forget');
  assert.deepEqual(page.sent('memory.forget'), [{ memory_id: 1, project_id: 'project_general', revision: 3 }]);
  assert.equal(page.sheet(), null);
  assert.equal(toastOf(page), null, 'nothing to undo without a change id');
});

test('Forget can be undone; a refused one says why and keeps the sheet', async (t) => {
  let answer = refuse('invalid_request', 'memory_protected');
  const page = await openMemory(t, {
    handlers: {
      'memory.forget': () => answer(),
      'memory.undo': () => ({ done: true, change_id: '' }),
    },
  });
  await page.tap('memory:project_general:1');
  await page.tap('forget');
  assert.equal(page.said(), 'Protected on your PC.');
  answer = () => { page.listed.memories.length = 0; return { done: true, change_id: 'op-3' }; };
  page.key('forget').click();
  page.key('forget').click();
  await settle();
  assert.equal(page.sent('memory.forget').length, 2);
  assert.equal(page.sheet(), null);
  assert.equal(toastOf(page).querySelector('span').textContent, 'Forgotten.');
  toastOf(page).querySelector('button').click();
  await settle();
  assert.deepEqual(page.sent('memory.undo'), [{ change_id: 'op-3', project_id: 'project_general' }]);
});

test('a long memory is shown whole and cannot be edited here, but can be forgotten', async (t) => {
  const long = `${'word '.repeat(90)}end`;
  const page = await openMemory(t, {
    memories: [memory({ text: long, project_id: 'project_garden', project_name: 'Garden' })],
  });
  await page.tap('memory:project_garden:1');
  assert.equal(page.sheet().querySelector('textarea'), null);
  assert.equal(page.sheet().querySelector('.rp-memtext').textContent, long);
  assert.match(page.sheet().textContent, /Too long to edit here\. Change it on your PC\./);
  assert.equal(page.key('save'), undefined);
  assert.match(page.sheet().textContent, /every chat of this project/);
  page.key('forget').click();
  await settle();
  assert.equal(page.sent('memory.forget').length, 1);
});

/* ---- usage ---- */

const range = (over) => ({
  turns: 1200, input_tokens: 1000000, output_tokens: 250000, total_tokens: 1250000, local_share: 0.75, active_days: 9, tokens_per_second: 42.25,
  models: [{ model: 'glimmer', turns: 900, total_tokens: 1000000, share: 0.75 }, { model: '<b>cloud</b>', turns: 300, total_tokens: 250000, share: 0.25 }],
  ...over,
});
// Thursday 24 December 2026 is the last day.
const DAYS = Array.from({ length: 371 }, (_, i) => {
  const date = new Date(2026, 11, 24 - 370 + i);
  const used = { 370: 400, 369: 100, 360: 1, 0: 999999 }[i];
  const two = (value) => String(value).padStart(2, '0');
  return { date: `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`, total_tokens: used || 0, turns: used ? 1 : 0 };
});
const stats = (over) => ({
  since: '2026-01-02',
  streak: { current: 2, longest: 5 },
  ranges: { '1d': range({ turns: 3, total_tokens: 900, tokens_per_second: null, local_share: null, models: [] }), '7d': range({ turns: 40 }), '30d': range(), all: range({ turns: 5000 }) },
  days: DAYS,
  ...over,
});
const openUsage = (t, answer = stats()) => open(t, createUsageView, { 'usage.stats': () => answer });
const facts = (page) => page.all('.rp-card div.rp-set').map((row) => [row.querySelector('.rp-set__t').textContent, row.querySelector('.rp-set__v').textContent]);

test('usage starts at 30 days with plain facts and a bar for each model, and another range needs no command', async (t) => {
  const page = await openUsage(t);
  assert.deepEqual(page.headers, [{ title: 'Usage' }]);
  assert.deepEqual(page.texts('[role="radio"]'), ['Today', '7 days', '30 days', 'All']);
  assert.equal(page.q('[role="radio"][aria-checked="true"]').textContent, '30 days');
  assert.deepEqual(facts(page), [
    ['Replies', '1,200'], ['Tokens', '1.3M'], ['Written per second', '42.3'], ['Ran on this PC', '75%'], ['Days used', '9'],
  ]);
  assert.deepEqual(page.texts('.rp-model .rp-set__t'), ['glimmer75% of replies', '<b>cloud</b>25% of replies']);
  assert.deepEqual(page.texts('.rp-model .rp-set__v'), ['1M tokens', '250K tokens']);
  assert.deepEqual(page.all('.rp-usebar').map((bar) => [bar.style.getPropertyValue('inline-size'), bar.getAttribute('aria-hidden')]), [['75%', 'true'], ['25%', 'true']]);
  assert.equal(page.q('#host b'), null);

  await page.tap('range:1d');
  assert.equal(page.q('[role="radio"][aria-checked="true"]').textContent, 'Today');
  assert.deepEqual(facts(page), [['Replies', '3'], ['Tokens', '900'], ['Days used', '9']]);
  assert.equal(page.all('.rp-model').length, 0);
  assert.deepEqual(page.texts('.rp-subhead'), ['Activity']);
  await page.tap('range:all');
  assert.equal(facts(page)[0][1], '5,000');
  assert.equal(page.calls.length, 1);
});

test('at most eight models are listed', async (t) => {
  const models = Array.from({ length: 11 }, (_, i) => ({ model: `m${i}`, turns: 1, total_tokens: 1, share: 0.09 }));
  const page = await openUsage(t, stats({ ranges: { ...stats().ranges, '30d': range({ models }) } }));
  assert.equal(page.all('.rp-model').length, 8);
});

test('activity is the last 12 weeks in four strengths, with its words and only the two months at its ends', async (t) => {
  const page = await openUsage(t);
  const grid = page.q('[role="img"]');
  assert.equal(grid.getAttribute('aria-label'), 'Days used in the last 12 weeks: 3');
  // Eleven whole weeks from a Monday, then Monday to Thursday of this one.
  assert.equal(grid.children.length, 11 * 7 + 4);
  const levels = [...grid.children].map((cell) => cell.getAttribute('data-level'));
  assert.deepEqual(levels.slice(-2), ['1', '4']);
  assert.equal(levels.filter((level) => level !== '0').length, 3);
  assert.deepEqual(page.texts('.rp-heatmonths span'), ['Oct', 'Dec']);
});

test('with no turns at all there is one quiet line', async (t) => {
  const page = await openUsage(t, stats({ ranges: { all: range({ turns: 0, models: [] }) } }));
  assert.equal(page.q('.rp-empty').textContent, 'Nothing counted yet.');
  assert.equal(page.all('[role="radio"], .rp-card, [role="img"]').length, 0);
});
