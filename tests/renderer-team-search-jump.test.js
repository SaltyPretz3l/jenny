'use strict';

// new-test-file: a new module (the "Jump to" group of the Team search, row 221) and its mounting in createSearch with
// a names provider; tests/renderer-team-search.test.js is at its 600-line cap. The search is mounted straight on a
// JSDOM page (in the app the tab's frame gives it the names; tests/renderer-team-tab-list.test.js covers that); the
// 300 ms wait runs on mocked timers.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const jump = require('../renderer/team/renderer-team-search-jump');

const entry = (name, extra = '') => ({ name, html: '<button type="button" class="team-row team-row--link" data-team-channel="' + name.replace(/\W/g, '') + '" title="Open ' + name.replace(/\W/g, '') + '"' + extra + '><span class="team-row__name">' + name.replace(/</g, '&lt;') + '</span><span class="team-row__meta">Channel</span></button>' });
const namesOf = (list) => list.map((e) => e.name);

test('match: every word, any case, a leading # ignored for "starts with", starts-with first, then the given order', () => {
  const entries = [entry('Design system'), entry('#systems'), entry('Weekly design review'), entry('Sync'), entry('design')];
  assert.deepEqual(namesOf(jump.match('DESIGN', entries)), ['Design system', 'design', 'Weekly design review']);
  assert.deepEqual(namesOf(jump.match('system design', entries)), ['Design system']);
  assert.deepEqual(namesOf(jump.match('  sys ', entries)), ['#systems', 'Design system'], 'the # is ignored: "#systems" starts with "sys"');
  assert.deepEqual(namesOf(jump.match('#sys', entries)), ['#systems', 'Design system']);
  assert.deepEqual(namesOf(jump.match('zzz', entries)), []);
  assert.deepEqual(namesOf(jump.match('ＤＥＳＩＧＮ', entries)), ['Design system', 'design', 'Weekly design review'], 'width variants fold (NFKC)');
});

test('match: at most six, none for an empty query, bad entries skipped', () => {
  const nine = Array.from({ length: 9 }, (_, i) => entry('room ' + i));
  assert.equal(jump.match('room', nine).length, 6);
  assert.deepEqual(namesOf(jump.match('room', nine)), nine.slice(0, 6).map((e) => e.name));
  assert.equal(jump.match('room', nine, 2).length, 2);
  for (const blank of ['', '   ', '#', undefined, null]) assert.deepEqual(jump.match(blank, nine), []);
  assert.deepEqual(jump.match('room', 'not a list'), []);
  assert.deepEqual(jump.match('room', null), []);
  const bad = [null, 'room', { name: 'room' }, { html: '<b>room</b>' }, { name: 5, html: 'x' }, entry('room ok')];
  assert.deepEqual(namesOf(jump.match('room', bad)), ['room ok']);
});

test('groupHtml and messagesHeadHtml: nothing for no match, one labelled group with the rows as given', () => {
  assert.equal(jump.groupHtml([]), '');
  assert.equal(jump.groupHtml(null), '');
  const one = entry('alpha');
  const two = entry('beta');
  const doc = new JSDOM('<body></body>').window.document;
  doc.body.innerHTML = jump.groupHtml([one, two]);
  const group = doc.body.firstElementChild;
  assert.equal(group.tagName, 'DIV');
  assert.equal(group.className, 'team-goto');
  assert.equal(group.getAttribute('role'), 'group');
  assert.equal(group.getAttribute('aria-label'), 'Jump to');
  assert.equal(group.firstElementChild.textContent, 'Jump to');
  assert.deepEqual([...group.querySelectorAll('button')].map((b) => b.dataset.teamChannel), ['alpha', 'beta']);
  assert.ok(group.innerHTML.endsWith(one.html + two.html), 'the rows are the entries own markup, in order');
  doc.body.innerHTML = jump.messagesHeadHtml();
  assert.equal(doc.body.children.length, 1);
  assert.equal(doc.body.textContent, 'Messages');
});

// ---- createSearch with a names provider, mounted on its own page

function mount(t, { names, answer = { ok: true, matches: [], next_cursor: null } } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="host"><div id="search"></div><div id="lists"></div></div></body>', { url: 'https://jenny.invalid/', pretendToBeVisual: true });
  const saved = {};
  for (const key of ['window', 'document', 'inventory', 'inventoryTextField']) saved[key] = globalThis[key];
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.inventory = { actionButton: require('../renderer/inventory/action-button').actionButton || require('../renderer/inventory/action-button') };
  globalThis.inventoryTextField = require('../renderer/inventory/text-field');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  delete require.cache[require.resolve('../renderer/team/renderer-team-search')];
  const searches = require('../renderer/team/renderer-team-search');
  const doc = dom.window.document;
  const calls = [];
  const jumped = [];
  const root = doc.getElementById('search');
  const lists = doc.getElementById('lists');
  const ctx = { online: true, direct: false, channelId: 'chan_a', channelTitleOf: (id) => id, author: () => ({ name: 'Dot' }) };
  const options = { root, lists, panel: doc.getElementById('host'), ctx: () => ctx, call: async (method, payload) => { if (method === 'search') return { ok: false, error: { code: 'CMP-TEAM-0007', reason: 'unsupported_operation' } }; calls.push({ method, payload }); return answer; }, // the unified `search` is tests/renderer-team-search-rows.test.js's; here the host cannot, and the old flow is asked
    hostWords: () => 'offline', onJump: (m) => jumped.push(m), onState: () => {} };
  if (names) options.names = names;
  const search = searches.createSearch(options);
  t.after(() => {
    search.dispose();
    for (const key of Object.keys(saved)) { if (saved[key] === undefined) delete globalThis[key]; else globalThis[key] = saved[key]; }
    dom.window.close();
  });
  const input = root.querySelector('.inv-text-field-control');
  const type = (text) => { input.value = text; input.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const press = (el, name) => { const event = new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }); el.dispatchEvent(event); return event; };
  const q = (selector) => root.querySelector(selector);
  const qa = (selector) => [...root.querySelectorAll(selector)];
  return { dom, doc, root, lists, search, input, type, press, q, qa, calls, jumped, active: () => doc.activeElement };
}
const micro = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };
const match = (seq) => ({ channel_id: 'chan_a', message_id: 'msg_' + String(seq).padStart(2, '0'), seq, root_id: null, author: { kind: 'member', member_id: 'mem_dot' }, created_at: new Date(Date.UTC(2026, 11, 1, 9, seq)).toISOString(), excerpt: 'room ' + seq });
const heads = (m) => m.qa('.team-results .team-panel__label').map((el) => el.textContent.replace(/\s+/g, ' ').trim());

test('"Jump to" lists the matching names (at most six) above "Messages" and the message rows, at once and without the host', async (t) => {
  const nine = Array.from({ length: 9 }, (_, i) => entry('room ' + i));
  const m = mount(t, { names: () => [...nine, entry('other')], answer: { ok: true, matches: [match(1), match(2)], next_cursor: null } });
  m.type('Room');
  assert.equal(m.q('.team-results').hidden, false, 'shown before any answer');
  assert.equal(m.calls.length, 0, 'nothing asked yet: the names are matched on this PC');
  assert.deepEqual(m.qa('.team-goto button').map((b) => b.dataset.teamChannel), nine.slice(0, 6).map((e) => e.name.replace(/\W/g, '')));
  assert.deepEqual(heads(m), ['Jump to', 'Messages'], 'the Messages heading stands below the group before the host answers');
  assert.equal(m.q('.team-goto').parentElement.nextElementSibling.className, 'team-results__rows');
  t.mock.timers.tick(300);
  await micro();
  assert.equal(m.calls.length, 1);
  assert.deepEqual(m.calls[0].payload, { query: 'Room', limit: 20 }, 'nothing about names goes to the host');
  assert.equal(m.qa('.team-result').length, 2);
  assert.deepEqual(heads(m), ['Jump to', 'Messages2'], 'the group, then the message heading with its count');
  const order = [...m.q('.team-results').children].map((el) => el.className);
  assert.deepEqual(order.slice(0, 2), ['team-results__goto', 'team-results__rows']);
  assert.ok(m.q('.team-results__goto > .team-goto'), 'the group is inside the results, above the rows');
  m.type('roo');
  assert.equal(m.qa('.team-goto button').length, 6, 'drawn again on every input');
  m.type('room 7');
  assert.deepEqual(m.qa('.team-goto button').map((b) => b.dataset.teamChannel), ['room7']);
});

test('no matching name: no "Jump to" and no "Messages" heading before an answer; clearing removes the group; a hostile name makes no element', async (t) => {
  const hostile = { name: '<img src=x onerror=alert(1)> room', html: '<button type="button" class="team-row team-row--link" data-team-channel="x" title="Open"><span class="team-row__name">&lt;img src=x onerror=alert(1)&gt; room</span></button>' };
  const m = mount(t, { names: () => [entry('alpha'), hostile] });
  m.type('zzz');
  assert.equal(m.q('.team-goto'), null);
  assert.deepEqual(heads(m), []);
  m.type('room');
  assert.equal(m.qa('.team-goto button').length, 1);
  assert.equal(m.q('.team-results img'), null);
  assert.match(m.q('.team-goto .team-row__name').textContent, /^<img src=x onerror=alert\(1\)> room$/);
  m.type('');
  assert.equal(m.q('.team-goto'), null, 'the field is empty: the group is gone');
  assert.equal(m.q('.team-results').hidden, true);
  m.type('alp');
  assert.equal(m.qa('.team-goto button').length, 1);
  m.press(m.input, 'Escape');
  assert.equal(m.q('.team-goto'), null);
  assert.equal(m.input.value, '');
  await micro();
});

test('the arrow keys cross both groups as one list; Enter on a "Jump to" row clicks it, and the click reaches the container and asks the host nothing', async (t) => {
  const m = mount(t, { names: () => [entry('room a'), entry('room b')], answer: { ok: true, matches: [match(1), match(2)], next_cursor: null } });
  m.type('room');
  t.mock.timers.tick(300);
  await micro();
  const goto = m.qa('.team-goto button');
  const results = m.qa('.team-result');
  assert.equal(goto.length, 2);
  assert.equal(results.length, 2);
  m.input.focus();
  const downs = [goto[0], goto[1], results[0], results[1]];
  let from = m.input;
  for (const next of downs) { assert.equal(m.press(from, 'ArrowDown').defaultPrevented, true); assert.equal(m.active(), next); from = next; }
  m.press(results[1], 'ArrowDown');
  assert.equal(m.active(), results[1], 'the last row stays');
  for (const back of [results[0], goto[1], goto[0], m.input]) { m.press(m.active(), 'ArrowUp'); assert.equal(m.active(), back); }
  const seen = [];
  m.root.addEventListener('click', (event) => seen.push(event.target.closest('button').dataset.teamChannel));
  const callsBefore = m.calls.length;
  goto[1].focus();
  m.press(goto[1], 'Enter');
  assert.deepEqual(seen, ['roomb'], 'a click bubbled to the container');
  goto[0].click();
  assert.deepEqual(seen, ['roomb', 'rooma']);
  assert.deepEqual(m.jumped, [], 'the search does not take it for a message');
  assert.equal(m.calls.length, callsBefore, 'nothing asked of the host');
  assert.equal(m.q('.team-results').hidden, false, 'the search itself does nothing with the click');
  m.press(goto[0], 'Escape');
  assert.equal(m.input.value, '', 'Esc on a "Jump to" row clears');
});

test('a row given as a function is built only when it matches; a greyed row is shown but is no stop for the arrows; with no text the list is not asked', (t) => {
  let asked = 0;
  const built = [];
  const lazy = (name, off = false) => ({ name, html: () => { built.push(name); return '<button type="button" class="team-row"' + (off ? ' disabled' : '') + ' data-n="' + name + '">' + name + '</button>'; } });
  const m = mount(t, { names: () => { asked += 1; return [lazy('room off', true), lazy('room on'), lazy('hall')]; } });
  m.type('   ');
  assert.equal(asked, 0);
  m.type('room');
  assert.deepEqual(built, ['room off', 'room on'], 'the row that does not match is never built');
  assert.equal(m.qa('.team-goto button').length, 2, 'the greyed row is drawn');
  m.input.focus();
  assert.equal(m.press(m.input, 'ArrowDown').defaultPrevented, true);
  assert.equal(m.active().dataset.n, 'room on', 'the first row a key can take');
});

test('without a names provider the region is as before', (t) => {
  const m = mount(t);
  m.type('room');
  assert.equal(m.q('.team-goto'), null);
  assert.deepEqual(heads(m), []);
  assert.equal(m.q('.team-results').hidden, false);
});
