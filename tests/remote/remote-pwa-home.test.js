'use strict';

// Home on the phone (row 277, Wave 5): the open loops and the scratchpad's notes, over a PC that answers like the
// adapter does.
// new-test-file: a new screen with its own fake transport; no earlier test file covers it.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { jt } = require('../../renderer/remote/remote-i18n');
const { createHomeView } = require('../../renderer/remote/views/home-view');

const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const refusal = (reason, detail) => Object.assign(new Error(reason), { reason, detail });
const refuse = (reason, detail) => () => { throw refusal(reason, detail); };
const copy = (value) => JSON.parse(JSON.stringify(value));

const loop = (over) => ({
  loop_id: 'l1', label: 'Call the bank', details: 'About the card', state: 'open', until: '', updated_at: '2026-12-24T08:00:00.000Z', session_id: '', ...over,
});
const note = (over) => ({ note_id: 'n1', title: 'List', text: 'milk', updated_at: '2026-12-24T08:00:00.000Z', ...over });
const HOME = () => ({
  loops: [
    loop(),
    loop({ loop_id: 'l2', label: 'Water the plants', state: 'later', until: '2026-12-28T09:00:00.000Z' }),
    loop({ loop_id: 'l3', label: 'Old one', state: 'done' }),
  ],
  notes: [note(), note({ note_id: 'n2', title: '', text: '\nbread and butter\nmore' }), note({ note_id: 'n3', title: '', text: '' })],
});

async function open(t, { home = HOME(), handlers = {} } = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div class="rp-shell"><div id="host"></div></div></div></body>', { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const calls = [];
  const gone = [];
  const headers = [];
  const pc = { home };
  const transport = {
    async command(operation, params) {
      calls.push({ operation, params });
      if (handlers[operation]) return handlers[operation](params, pc);
      return copy(pc.home);
    },
  };
  let now = { session: 'one' };
  const listeners = [];
  const state = {
    get: () => now,
    subscribe: (listener) => { listeners.push(listener); return () => {}; },
    signOut: () => { now = { session: 'two' }; for (const listener of listeners) listener(now); },
  };
  const nav = { go: (route, params) => gone.push([route, params]), setHeader: (header) => headers.push(header) };
  const view = createHomeView({ transport, nav, jt, state });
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
    control.value = value;
    control.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    return control;
  };
  const closeSheet = async () => { sheet().querySelector('[data-action="sheet-close"]').click(); await settle(); };
  return { doc, q, all, key, tap, sheet, sheets, said, sent, type, closeSheet, pc, gone, headers, state };
}

const words = (row) => row.querySelector('.rp-set__t').textContent;

test('Home draws the two places, open and later loops, the done ones folded, and the notes; words stay text', async (t) => {
  const home = HOME();
  home.loops[0].label = '<img src=x onerror=1>';
  const page = await open(t, { home });
  assert.equal(page.headers.at(-1).title, 'Home');
  assert.deepEqual(page.all('.rp-subhead').map((node) => node.textContent), ['Open loops', 'Later', 'Notes']);
  assert.equal(page.q('#host img'), null);
  const rows = page.all('#host .rp-set').map(words);
  assert.deepEqual(rows.slice(0, 4), ['Calendar', 'Reminders', '<img src=x onerror=1>', 'Add one']);
  assert.match(rows[4], /^Water the plantsBack .*28.*\d:\d\d/);
  assert.deepEqual(rows.slice(5), ['List', 'bread and butter', 'Empty note']);
  assert.equal(page.key('loop:l3'), undefined);
  assert.equal(page.key('done').textContent, 'Done (1)');
  assert.equal(page.key('done').getAttribute('aria-expanded'), 'false');
  await page.tap('done');
  assert.equal(words(page.key('loop:l3')), 'Old one');
  await page.tap('done');
  assert.equal(page.key('loop:l3'), undefined);
});

test('Calendar and Reminders open their screens with the way back to Home', async (t) => {
  const page = await open(t);
  await page.tap('calendar');
  await page.tap('reminders');
  const backTo = { route: 'home', params: {} };
  assert.deepEqual(page.gone, [['calendar', { name: 'Calendar', backTo }], ['schedules', { name: 'Reminders', backTo }]]);
});

test('nothing to come back to and no notes say what would be there', async (t) => {
  const page = await open(t, { home: { loops: [], notes: [] } });
  assert.deepEqual(page.all('#host .rp-empty').map((node) => node.textContent), [
    'Things you want to come back to show here.', 'Notes from your PC’s scratchpad show here.',
  ]);
  assert.ok(page.key('add'));
  assert.equal(page.key('done'), undefined);
});

test('Add one sends once, keeps the sheet and its text on a refusal, and takes the answer without reading again', async (t) => {
  let answer = refuse('not_reachable', 'home');
  const page = await open(t, { handlers: { 'home.loop_add': (params, pc) => answer(params, pc) } });
  await page.tap('add');
  assert.equal(page.key('add-save').disabled, true);
  page.type('loop-label', '   ');
  assert.equal(page.key('add-save').disabled, true);
  page.type('loop-label', ' Pay the rent ');
  page.type('loop-details', 'Friday');
  assert.equal(page.key('loop-label').getAttribute('maxlength'), '200');
  assert.equal(page.key('loop-details').getAttribute('maxlength'), '4000');
  await page.tap('add-save');
  assert.equal(page.said(), 'Your PC could not do that. Try again.');
  assert.equal(page.key('loop-label').value, ' Pay the rent ');

  let done;
  answer = () => new Promise((resolve) => { done = resolve; });
  page.key('add-save').click();
  page.key('add-save').click();
  await settle();
  assert.deepEqual(page.sent('home.loop_add'), [{ label: 'Pay the rent', details: 'Friday' }, { label: 'Pay the rent', details: 'Friday' }]);
  done({ loops: [loop({ loop_id: 'l9', label: 'Pay the rent' })], notes: [] });
  await settle();
  assert.equal(page.sheet(), null);
  assert.equal(words(page.key('loop:l9')), 'Pay the rent');
  assert.deepEqual(page.sent('home.get'), [{}]);
});

test('an open loop: Save is off until a field differs, and each move says where to', async (t) => {
  const page = await open(t);
  await page.tap('loop:l1');
  assert.equal(page.key('loop-save').disabled, true);
  page.type('loop-details', 'About the new card');
  assert.equal(page.key('loop-save').disabled, false);
  await page.tap('loop-save');
  assert.deepEqual(page.sent('home.loop_edit'), [{ loop_id: 'l1', label: 'Call the bank', details: 'About the new card' }]);
  assert.equal(page.sheet(), null);

  for (const [name, to] of [['loop-done', 'done'], ['later_today', 'later_today'], ['tomorrow', 'tomorrow'], ['next_week', 'next_week']]) {
    await page.tap('loop:l1');
    page.key(name).click();
    page.key(name).click();
    await settle();
    assert.deepEqual(page.sent('home.loop_move').at(-1), { loop_id: 'l1', to });
    assert.equal(page.sheet(), null);
  }
  assert.equal(page.sent('home.loop_move').length, 4);
});

test('a put-off loop can only be brought back, a done one only opened again', async (t) => {
  const page = await open(t);
  await page.tap('loop:l2');
  assert.equal(page.key('loop-done'), undefined);
  assert.equal(page.key('tomorrow'), undefined);
  assert.equal(page.key('loop-chat'), undefined);
  await page.tap('loop-back');
  await page.tap('done');
  await page.tap('loop:l3');
  assert.equal(page.key('loop-done'), undefined);
  assert.equal(page.key('loop-back'), undefined);
  await page.tap('loop-again');
  assert.deepEqual(page.sent('home.loop_move'), [{ loop_id: 'l2', to: 'open' }, { loop_id: 'l3', to: 'open' }]);
});

test('a loop from a chat opens it; Delete is asked once and Keep it sends nothing', async (t) => {
  const home = HOME();
  home.loops[0].session_id = 's_1';
  let answer = refuse('not_reachable', 'home');
  const page = await open(t, { home, handlers: { 'home.loop_delete': (params, pc) => answer(params, pc) } });
  await page.tap('loop:l1');
  await page.tap('loop-chat');
  assert.deepEqual(page.gone, [['chat', { session_id: 's_1', backTo: { route: 'home', params: {} } }]]);
  assert.equal(page.sheet(), null);

  await page.tap('loop:l1');
  await page.tap('loop-delete');
  assert.equal(page.sheet().querySelector('h2').textContent, 'Delete Call the bank?');
  await page.tap('loop-keep');
  assert.deepEqual(page.sent('home.loop_delete'), []);
  await page.tap('loop-delete');
  await page.tap('loop-delete-yes');
  assert.equal(page.said(), 'Your PC could not do that. Try again.');
  assert.equal(page.sheets().length, 2);
  answer = (params, pc) => ({ loops: pc.home.loops.slice(1), notes: pc.home.notes });
  await page.tap('loop-delete-yes');
  assert.deepEqual(page.sent('home.loop_delete'), [{ loop_id: 'l1' }, { loop_id: 'l1' }]);
  assert.equal(page.sheets().length, 0);
  assert.equal(page.key('loop:l1'), undefined);
});

test('a note saves against the text the phone read, once', async (t) => {
  let done;
  const page = await open(t, { handlers: { 'home.note_save': () => new Promise((resolve) => { done = resolve; }) } });
  await page.tap('note:n1');
  assert.equal(page.sheet().querySelector('h2').textContent, 'List');
  assert.equal(page.key('note-text').value, 'milk');
  assert.equal(page.key('note-text').getAttribute('maxlength'), '4000');
  assert.equal(page.key('note-save').disabled, true);
  assert.equal(page.key('note-theirs').hidden, true);
  page.type('note-text', 'milk, eggs');
  assert.match(page.sheet().textContent, /Not saved yet\./);
  page.key('note-save').click();
  page.key('note-save').click();
  await settle();
  assert.deepEqual(page.sent('home.note_save'), [{ note_id: 'n1', was: 'milk', text: 'milk, eggs' }]);
  done({ loops: [], notes: [note({ text: 'milk, eggs' })] });
  await settle();
  assert.equal(page.sheet(), null);
  await page.tap('note:n1');
  assert.equal(page.key('note-text').value, 'milk, eggs');
  assert.doesNotMatch(page.sheet().textContent, /Not saved yet\./);
});

test('a note changed on the PC is never written over: the typed text stays until the PC’s is asked for', async (t) => {
  const page = await open(t, {
    handlers: {
      'home.note_save': (params, pc) => {
        pc.home.notes[0].text = 'oat milk';
        throw refusal('stale_approval', 'note_changed');
      },
    },
  });
  await page.tap('note:n1');
  page.type('note-text', 'milk, eggs');
  await page.tap('note-save');
  assert.equal(page.said(), 'It changed on your PC since you opened it.');
  assert.equal(page.key('note-text').value, 'milk, eggs');
  assert.equal(page.key('note-theirs').hidden, false);
  assert.equal(page.key('note-theirs').textContent, 'Use what is on my PC');
  await page.tap('note-save');
  assert.deepEqual(page.sent('home.note_save').map((params) => params.was), ['milk', 'milk']);
  await page.tap('note-theirs');
  assert.equal(page.key('note-text').value, 'oat milk');
  assert.equal(page.key('note-theirs').hidden, true);
  assert.equal(page.key('note-save').disabled, true);
  assert.equal(page.said(), '');
  await page.closeSheet();
  await page.tap('note:n1');
  assert.equal(page.key('note-text').value, 'oat milk');
});

test('a note with Windows line ends is not taken for typed, and saves against the text as the PC has it', async (t) => {
  const page = await open(t, { home: { loops: [], notes: [note({ text: 'milk\r\neggs' })] } });
  await page.tap('note:n1');
  assert.equal(page.key('note-save').disabled, true);
  assert.doesNotMatch(page.sheet().textContent, /Not saved yet\./);
  page.type('note-text', 'milk\neggs\nbread');
  await page.tap('note-save');
  assert.deepEqual(page.sent('home.note_save'), [{ note_id: 'n1', was: 'milk\r\neggs', text: 'milk\neggs\nbread' }]);
});

test('typed and not saved is kept in memory for its note until the sign-in ends', async (t) => {
  const page = await open(t);
  await page.tap('note:n1');
  page.type('note-text', 'half a thought');
  await page.closeSheet();
  await page.tap('note:n2');
  assert.equal(page.key('note-text').value, '\nbread and butter\nmore');
  await page.closeSheet();
  await page.tap('note:n1');
  assert.equal(page.key('note-text').value, 'half a thought');
  assert.match(page.sheet().textContent, /Not saved yet\./);
  await page.closeSheet();
  page.state.signOut();
  await page.tap('note:n1');
  assert.equal(page.key('note-text').value, 'milk');
});
