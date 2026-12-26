'use strict';

// new-test-file: Team UI audit 2026-12-14 N1, N2, N3 and M3 span the search field, the channel header, the People rows and the message log;
// each existing file for those surfaces is at or near its line cap. Real modules over the harness bridge (renderer-team-search.test.js's pattern).

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { DOT, ME, MAYA, CHAT_MEMBERS, micro, pushed, message, memberTeam, openChat, liveTimers, type, key, searchField: field, searchMatch: match, chatMember } = require('./helpers/team-settings-harness');
const rows = require('../renderer/team/renderer-team-message-row');

const searchButton = (h) => h.view.q('[data-team-tab-action="search"]');
const shellOf = (h) => h.view.q('.team-shell');
const backButton = (h) => h.view.q('.team-search__back');
const found = (matches) => ({ ok: true, matches, next_cursor: null });
const active = (h) => h.window.document.activeElement;

function timed(t) { t.mock.timers.enable({ apis: ['setTimeout'] }); return liveTimers(t, { keep: (ms) => ms === 300 || ms === 3000 }); }
async function search(t, h, text) { type(h, text, field(h)); t.mock.timers.tick(300); await micro(); }
// The view under 720 px: the head's Back is on screen (the tab asks `checkVisibility`) and the list screen hides the channel.
async function narrowChat(t, options = {}) {
  const made = await openChat({ narrow: true, messages: [message(1), message(2)], answers: { chatSearch: found([match(2)]) }, ...options });
  const proto = made.h.window.HTMLElement.prototype;
  proto.checkVisibility = function () { return true; };
  made.h.cleanups.push(() => { delete proto.checkVisibility; });
  t.after(made.h.restore);
  timed(t);
  return made;
}

// ---------------------------------------------------------------- N1

test('N1: under 720 px Escape clears a typed query first, then an empty one returns to the channel and the search button', async (t) => {
  const { h } = await narrowChat(t);
  searchButton(h).focus();
  key(h, searchButton(h), 'f', { ctrlKey: true, shiftKey: true });
  assert.equal(shellOf(h).dataset.screen, 'list');
  await search(t, h, 'message');
  key(h, field(h), 'Escape');
  assert.equal(field(h).value, '');
  assert.equal(shellOf(h).dataset.screen, 'list', 'the first Escape only clears');
  assert.equal(active(h), field(h), 'and keeps the focus in the field for the second');
  key(h, field(h), 'Escape');
  assert.equal(shellOf(h).dataset.screen, 'channel', 'an empty field returns to the channel');
  assert.equal(active(h), searchButton(h), 'with the focus on the search button');
});

test('N1: the list screen leads with Back to the channel; it clears the search, shows the channel and focuses the search button', async (t) => {
  const { h } = await narrowChat(t);
  searchButton(h).focus();
  key(h, searchButton(h), 'f', { ctrlKey: true, shiftKey: true });
  await search(t, h, 'message');
  assert.equal(backButton(h).textContent.trim(), 'Back to #team');
  assert.equal(backButton(h).hidden, false);
  backButton(h).click();
  await micro();
  assert.equal(shellOf(h).dataset.screen, 'channel');
  assert.equal(field(h).value, '');
  assert.equal(h.view.q('.team-results').hidden, true);
  assert.equal(active(h), searchButton(h));
});

test('N1: Back restores the log\'s scroll position when hiding the channel reset it', async (t) => {
  const { h, box, scroller } = await narrowChat(t);
  const log = scroller();
  let top = 0;
  Object.defineProperty(log, 'scrollTop', { configurable: true, get: () => top, set: (value) => { top = value; } });
  box.scroll(log, 120);
  searchButton(h).focus();
  key(h, searchButton(h), 'f', { ctrlKey: true, shiftKey: true });
  top = 0; // what the engine does to a log that was display: none
  backButton(h).click();
  await micro();
  assert.equal(top, 120);
});

test('N1: in a wide window Escape on an empty field also returns the focus to the search button', async (t) => {
  const { h } = await openChat({ messages: [message(1)] });
  t.after(h.restore);
  const composer = h.view.q('.team-composer__input');
  composer.focus();
  key(h, composer, 'f', { ctrlKey: true, shiftKey: true });
  assert.equal(active(h), field(h));
  key(h, field(h), 'Escape');
  assert.equal(active(h), searchButton(h));
});

// ---------------------------------------------------------------- N2

test('N2: the compact header names the team and the audience, and two teams\' #team read differently', async (t) => {
  const { h } = await openChat({});
  t.after(h.restore);
  const compact = () => h.view.q('[data-team-region="head"] .team-head__compact');
  assert.equal(compact().textContent, 'Dot lab · 2 people');
  await pushed(() => h.listeners.state({ teams: [memberTeam({ team_name: 'Studio two' })] }));
  assert.equal(h.view.q('[data-team-region="head"] .team-head__name').textContent, '#team', 'the channel name alone does not tell the teams apart');
  assert.equal(compact().textContent, 'Studio two · 2 people');
});

// ---------------------------------------------------------------- N3

test('N3: each person row says its state in words (online, away, offline, unknown) and carries a distinct mark', async (t) => {
  const members = [...CHAT_MEMBERS, chatMember(MAYA, 'Maya', { state: 'away' }), chatMember('member_lena', 'Lena', { state: 'offline' }), chatMember('member_zed', 'Zed', { state: 'sleeping' })];
  const { h } = await openChat({ members });
  t.after(h.restore);
  const list = h.view.q('[data-team-people-list]');
  const own = [...list.querySelectorAll(':scope > li')].find((li) => li.textContent.includes('(you)'));
  assert.match(own.textContent, /\(you\)\s*, online$/, 'your own row is not a button: its text says the state');
  const label = (id) => list.querySelector(`[data-member-id="${id}"]`).getAttribute('aria-label');
  assert.equal(label(ME), 'Message Olive Owner, online');
  assert.equal(label(MAYA), 'Message Maya, away');
  assert.equal(label('member_lena'), 'Message Lena, offline');
  assert.equal(label('member_zed'), 'Message Zed, status unknown');
  const marks = (id) => list.querySelector(`[data-member-id="${id}"] .team-dot`).dataset.p;
  assert.deepEqual([marks(ME), marks(MAYA), marks('member_lena'), marks('member_zed')], ['online', 'away', 'offline', 'unknown']);
});

// ---------------------------------------------------------------- M3

test('M3: the log has one instruction, hidden from sight and referenced by the log', async (t) => {
  const { h, scroller } = await openChat({ messages: [message(1), message(2)] });
  t.after(h.restore);
  const log = scroller();
  const help = h.window.document.getElementById(log.getAttribute('aria-describedby'));
  assert.equal(help.textContent, 'Arrow keys move between messages. R replies, L copies a link, Shift+F10 opens more actions.');
  assert.equal(help.classList.contains('sr-only'), true);
  assert.equal(h.view.qa('[data-team-region="timeline"] .sr-only:not([data-team-log-announce])').length, 1, 'once per log, not once per message');
  assert.deepEqual([...log.querySelectorAll('.team-msg')].map((el) => el.tabIndex).sort(), [-1, 0], 'one tab stop');
  assert.ok([...log.querySelectorAll('.team-acts button')].every((el) => el.tabIndex === -1), 'the row buttons stay out of the tab order');
});

test('M3: the message menu shows each shortcut and names it for assistive technology', async (t) => {
  const { h, scroller } = await openChat({ messages: [message(1, { author: { kind: 'member', member_id: DOT } })] });
  t.after(h.restore);
  const row = scroller().querySelector('.team-msg');
  row.focus();
  key(h, row, 'F10', { shiftKey: true });
  const menu = h.window.document.querySelector('.team-msg-menu');
  const shown = (value) => { const el = menu.querySelector(`[data-value="${value}"]`); return [el.querySelector('.inv-context-menu-shortcut').textContent, el.getAttribute('aria-keyshortcuts')]; };
  assert.deepEqual(shown('reply'), ['R', 'R']);
  assert.deepEqual(shown('copy-link'), ['L', 'L']);
  assert.deepEqual(shown('pin'), ['P', 'P']);
  assert.deepEqual(shown('edit'), ['E', 'E']);
  assert.deepEqual(shown('delete'), ['Del', 'Delete']);
});

test('M3: when the focused message disappears the focus moves to the nearest remaining message, else the log', () => {
  const dom = new JSDOM('<div id="log" tabindex="-1"></div>');
  const log = dom.window.document.getElementById('log');
  const nodes = new Map();
  const fill = (el, item) => { el.className = 'team-msg'; el.dataset.sig = item.sig; el.tabIndex = el.tabIndex === 0 ? 0 : -1; };
  const items = (ids) => ids.map((id) => ({ key: 'msg:' + id, sig: id }));
  const patch = (ids) => rows.patchRows(log, nodes, items(ids), fill, () => {});
  patch(['a', 'b', 'c']);
  nodes.get('msg:b').focus();
  patch(['a', 'c']);
  assert.equal(dom.window.document.activeElement, nodes.get('msg:c'), 'the next message takes it');
  assert.equal(nodes.get('msg:c').tabIndex, 0);
  patch(['a']);
  assert.equal(dom.window.document.activeElement, nodes.get('msg:a'), 'else the previous one');
  assert.equal([...log.querySelectorAll('.team-msg')].filter((el) => el.tabIndex === 0).length, 1);
  nodes.get('msg:a').focus();
  patch([]);
  assert.equal(dom.window.document.activeElement, log);
});

