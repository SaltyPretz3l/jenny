'use strict';

// new-test-file: the unified search (row 223 Phase 7, C11) is a new module, renderer-team-search-rows.js (what a result is
// and how each kind draws), plus the search's second flow (`search`, the kinds control, the notes); tests/renderer-team-search.test.js
// is at 581 of its 600 lines. The first group runs the module alone; the rest run the real tab over the harness bridge, with
// the 300 ms wait on mocked timers.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { OTHER, CHAN, DOT, MAYA, ME, CHAT_MEMBERS, micro, flush, elapse, SEARCH_WAIT_MS, msgId, chatMember, openChat, heldAnswers, liveTimers, type, key, harness, layout,
  chatChannel, overview, memberTeam, searchField: field } = require('./helpers/team-settings-harness');
const { dmChannelId } = require('../services/host/team-chat-schema');
const searchRows = require('../renderer/team/renderer-team-search-rows');

const P1 = 'project_aaaaaaaaaaaa';
const S1 = 'sess_' + 'a'.repeat(32);
const NOW = Date.now();
const iso = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();
const message = (seq, over = {}) => ({ kind: 'message', at: iso(seq), channel_id: CHAN, message_id: msgId(seq), seq, root_id: null, author: { kind: 'member', member_id: DOT }, excerpt: `Message ${seq} tokens`, ...over });
const chat = (over = {}) => ({ kind: 'chat', at: iso(5), project_id: P1, session_id: S1, message_id: 'turn_one', author: { kind: 'jenny' }, title: 'Release notes colours', excerpt: 'I added six colour tokens to tokens.css', ...over });
const decision = (over = {}) => ({ kind: 'decision', at: iso(60 * 24 * 40), project_id: P1, decision_id: 'dec_one', author_member_id: MAYA, title: 'Colours live in tokens.css only', excerpt: 'Colours live in tokens.css only', ...over });
const brief = (over = {}) => ({ kind: 'brief', at: iso(60 * 24 * 3), project_id: P1, excerpt: 'Keep every colour in tokens', ...over });
const file = (over = {}) => ({ kind: 'file', project_id: P1, path: 'src/styles/tokens.css', ...over });
const answer = (results, over = {}) => ({ ok: true, results, more: false, partial: false, next_before: null, ...over });
const refusal = (reason) => ({ ok: false, error: { code: 'CMP-TEAM-0007', reason } });
const PEOPLE = [...CHAT_MEMBERS, chatMember(MAYA, 'Maya')];
const MIXED = [chat(), message(2), decision(), brief(), file(), file({ path: 'docs/design-tokens.md' })];

// ---- the module alone

test('fromResult: each of the five shapes becomes one item; the message one is the match the jump already reads', () => {
  const items = MIXED.map((result) => searchRows.fromResult(result));
  assert.deepEqual(items.map((item) => item.kind), ['chat', 'message', 'decision', 'brief', 'file', 'file']);
  assert.equal(new Set(items.map((item) => item.key)).size, items.length, 'one key each');
  assert.deepEqual(items[1].data, { channel_id: CHAN, message_id: msgId(2), seq: 2, root_id: null, author: { kind: 'member', member_id: DOT }, created_at: message(2).at, excerpt: message(2).excerpt });
  assert.equal(Object.hasOwn(items[1].data, 'kind'), false, 'no `kind`: the tab reads that as an intent');
  assert.equal(searchRows.fromResult(message(3, { root_id: msgId(1) })).data.root_id, msgId(1));
});

test('fromResult: a malformed shape is not an item', () => {
  const bad = [null, 'text', 7, [], {}, { kind: 'wiki' }, { ...message(1), message_id: 4 }, { ...message(1), channel_id: undefined }, { ...message(1), seq: 'one' }, { ...message(1), excerpt: 4 },
    { ...chat(), session_id: undefined }, { ...chat(), project_id: 3 }, { ...chat(), author: 'Jenny' }, { ...chat(), author: { kind: 'robot' } }, { ...chat(), title: 5 },
    { ...decision(), decision_id: undefined }, { ...decision(), excerpt: null }, { ...brief(), project_id: undefined }, { ...brief(), excerpt: {} },
    { ...file(), path: '' }, { ...file(), path: 'a\nb' }, { ...file(), path: 7 }, { ...file(), project_id: undefined }];
  for (const result of bad) assert.equal(searchRows.fromResult(result), null, JSON.stringify(result));
  assert.ok(searchRows.fromResult({ ...chat(), author: { kind: 'member', member_id: null } }), 'a member the host no longer knows is a Former member, not a bad row');
  assert.ok(searchRows.fromResult({ ...decision(), author_member_id: null }));
  assert.ok(searchRows.fromResult({ ...message(1), at: 'not a date' }), 'a bad date draws without one');
});

test('intentOf: the exact object each kind emits, and none for a channel message', () => {
  const [c, m, d, b, f] = MIXED.map((result) => searchRows.fromResult(result));
  assert.deepEqual(searchRows.intentOf(c, OTHER), { kind: 'conversation', teamId: OTHER, projectId: P1, sessionId: S1, messageId: 'turn_one' });
  assert.deepEqual(searchRows.intentOf(d, OTHER), { kind: 'project', teamId: OTHER, projectId: P1, view: 'settings', decisionId: 'dec_one' });
  assert.deepEqual(searchRows.intentOf(b, OTHER), { kind: 'project', teamId: OTHER, projectId: P1, view: 'settings', section: 'brain' });
  assert.deepEqual(searchRows.intentOf(f, OTHER), { kind: 'files', teamId: OTHER, projectId: P1, path: 'src/styles/tokens.css' });
  assert.equal(searchRows.intentOf(m, OTHER), null);
});

test('C13: right-clicking search result rows offers Open, Copy text, and Copy path on file results', async (t) => {
  const h = await open(t, { search: answer([message(2), file()]) });
  await ask(t, h, 'tokens');
  const copied = [];
  h.window.jennyShell = { ...(h.window.jennyShell || {}), clipboard: { writeText: async (text) => { copied.push(text); } } };
  const doc = h.window.document;
  const menu = () => [...doc.querySelectorAll('.inv-context-menu .inv-context-menu-item')].map((el) => ({ value: el.getAttribute('data-value'), el }));
  const rightClick = (el) => { const ev = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 30, clientY: 40 }); el.dispatchEvent(ev); return ev; };

  const [msgRow, fileRow] = rowsOf(h);
  assert.equal(rightClick(msgRow).defaultPrevented, true);
  assert.deepEqual(menu().map((i) => i.value), ['open', 'copy-text']);
  menu().find((i) => i.value === 'copy-text').el.click();
  await micro();
  assert.equal(copied[0], 'Message 2 tokens');

  assert.equal(rightClick(fileRow).defaultPrevented, true);
  assert.deepEqual(menu().map((i) => i.value), ['open', 'copy-text', 'copy-path']);
  menu().find((i) => i.value === 'copy-path').el.click();
  await micro();
  assert.equal(copied[1], 'src/styles/tokens.css');

  rightClick(msgRow);
  menu().find((i) => i.value === 'open').el.click();
  await micro();
  assert.equal(rowsOf(h)[0].getAttribute('aria-current'), 'true', 'Open activated the result');
});

// ---- the real tab

const searchField = (h) => field(h);
const rowsOf = (h) => h.view.qa('.team-result');
const keysOf = (h) => rowsOf(h).map((el) => el.dataset.resultKey);
const note = (h) => h.view.q('.team-results__note').textContent.replace(/\s+/g, ' ').trim();
const heading = (h) => [...h.view.q('.team-results__rows .team-panel__label').children].map((el) => el.textContent).join(' ');
const kinds = (h) => h.view.q('.team-results__kinds');
const more = (h) => h.view.q('.team-results__more');
const searchCalls = (h) => h.sent('search').map((call) => call.payload);
const legacyCalls = (h) => h.sent('chatSearch').map((call) => call.payload);
const textOf = (el, selector) => { const part = el.querySelector(selector); return part ? part.textContent : null; };
const marks = (el) => [...el.querySelectorAll('mark')].map((m) => m.textContent);
const timed = (t) => { t.mock.timers.enable({ apis: ['setTimeout'] }); return liveTimers(t, { keep: (ms) => ms === 300 || ms === 3000 }); };

async function ask(t, h, text) {
  type(h, text, searchField(h));
  t.mock.timers.tick(300);
  await micro();
}
async function open(t, answers) {
  const { h } = await openChat({ members: PEOPLE, answers });
  t.after(h.restore);
  timed(t);
  return h;
}
const pick = (h, value) => { globalThis.inventory.segmentedControl.select(kinds(h), value); };

test('outside a direct conversation the box asks `search` with the trimmed query and limit 20, and never `chatSearch`', async (t) => {
  const h = await open(t, { search: answer(MIXED) });
  await ask(t, h, '  tokens ');
  assert.deepEqual(searchCalls(h), [{ team_id: OTHER, query: 'tokens', limit: 20 }]);
  assert.equal(legacyCalls(h).length, 0);
  assert.equal(rowsOf(h).length, 6);
  assert.equal(heading(h), 'Results 6');
});

test('the kinds control: five options, All on, only with results; each kind asks that kind alone, All asks without `kinds`', async (t) => {
  const h = await open(t, { search: (p) => answer(p.kinds ? MIXED.filter((r) => r.kind === p.kinds[0].replace(/s$/, '')) : MIXED) });
  type(h, 'tokens', searchField(h));
  assert.equal(kinds(h), null, 'nothing to filter before the host answers');
  t.mock.timers.tick(300);
  await micro();
  const group = kinds(h);
  assert.equal(group.getAttribute('role'), 'radiogroup');
  assert.deepEqual([...group.querySelectorAll('[role=radio]')].map((el) => el.textContent.trim()), ['All', 'Messages', 'Chats', 'Decisions', 'Files']);
  assert.equal(group.querySelector('[aria-checked=true]').dataset.value, 'all');
  assert.ok(group.classList.contains('team-results__kinds'));
  for (const [value, count] of [['messages', 1], ['chats', 1], ['decisions', 1], ['files', 2]]) {
    pick(h, value);
    await micro();
    assert.deepEqual(searchCalls(h).at(-1), { team_id: OTHER, query: 'tokens', limit: 20, kinds: [value] });
    assert.equal(rowsOf(h).length, count, value);
    assert.equal(kinds(h).querySelector('[aria-checked=true]').dataset.value, value, 'the choice stays on');
  }
  pick(h, 'all');
  await micro();
  assert.deepEqual(searchCalls(h).at(-1), { team_id: OTHER, query: 'tokens', limit: 20 });
  assert.equal(rowsOf(h).length, 6);
});

test('a kind with nothing keeps the control (so another can be chosen) and says nothing was found; a plain query with nothing has no control', async (t) => {
  const h = await open(t, { search: (p) => answer(p.kinds ? [] : [chat()]) });
  await ask(t, h, 'tokens');
  pick(h, 'files');
  await micro();
  assert.equal(rowsOf(h).length, 0);
  assert.ok(kinds(h), 'still there');
  assert.equal(note(h), 'Nothing in channels, Project Chats, decisions or file names matches "tokens".');
  pick(h, 'all');
  await micro();
  assert.equal(rowsOf(h).length, 1);
});

test('the kinds control is not drawn for a plain query with nothing found', async (t) => {
  const h = await open(t, { search: answer([]) });
  await ask(t, h, 'zeppelin');
  assert.equal(kinds(h), null);
  assert.equal(note(h), 'Nothing in channels, Project Chats, decisions or file names matches "zeppelin".');
  assert.equal(h.view.q('.team-results__rows .team-panel__label'), null, 'no heading with no rows');
});

test('each row kind: author, day, place, the text with the match marked, the key; Jenny by name, a gone member as Former member', async (t) => {
  const h = await open(t, { search: answer([chat(), chat({ message_id: 'turn_two', author: { kind: 'member', member_id: MAYA } }), chat({ message_id: 'turn_three', author: { kind: 'member', member_id: null } }),
    message(2, { channel_id: 'chan_project_web' }), message(3), decision(), decision({ decision_id: 'dec_two', title: 'Palette', excerpt: 'every colour in tokens' }), brief(), file()]) });
  await ask(t, h, 'tokens');
  const [jenny, maya, gone, other, plain, dec, decBody, bf, fl] = rowsOf(h);
  assert.equal(jenny.dataset.resultKey, 'chat:' + S1 + ':turn_one');
  assert.equal(jenny.dataset.messageId, 'turn_one');
  assert.equal(textOf(jenny, '.team-result__who'), 'Jenny');
  assert.match(textOf(jenny, '.team-result__when'), /^(Today|Yesterday) \S/);
  assert.equal(textOf(jenny, '.team-result__where'), 'Release notes colours');
  assert.equal(textOf(jenny, '.team-result__text'), 'I added six colour tokens to tokens.css');
  assert.deepEqual(marks(jenny), ['tokens', 'tokens']);
  assert.equal(textOf(maya, '.team-result__who'), 'Maya');
  assert.equal(textOf(gone, '.team-result__who'), 'Former member');
  assert.equal(textOf(other, '.team-result__who'), 'Dot');
  assert.equal(textOf(other, '.team-result__where'), '#web');
  assert.equal(other.dataset.messageId, msgId(2));
  assert.equal(textOf(plain, '.team-result__where'), null, 'a message of the shown channel names no place');
  assert.deepEqual(marks(plain), ['tokens']);
  assert.equal(textOf(dec, '.team-result__who'), 'Maya');
  assert.match(textOf(dec, '.team-result__when'), /^[^:]*\d[^:]*$/, 'a date, no time');
  assert.equal(textOf(dec, '.team-result__where'), 'Decision');
  assert.equal(textOf(dec, '.team-result__text'), 'Colours live in tokens.css only');
  assert.deepEqual(marks(dec), ['tokens']);
  assert.equal(textOf(decBody, '.team-result__text'), 'every colour in tokens', 'a title without the match: the excerpt that holds it');
  assert.deepEqual(marks(decBody), ['tokens']);
  assert.equal(textOf(bf, '.team-result__who'), null);
  assert.equal(textOf(bf, '.team-result__where'), 'Brief');
  assert.match(textOf(bf, '.team-result__when'), /^[^:]+$/, 'a day, no time');
  assert.deepEqual(marks(bf), ['tokens']);
  assert.equal(textOf(fl, '.team-result__who'), 'src/styles');
  assert.equal(textOf(fl, '.team-result__where'), 'File');
  assert.equal(textOf(fl, '.team-result__text'), 'tokens.css');
  assert.deepEqual(marks(fl), ['tokens']);
  assert.equal(fl.querySelector('time'), null, 'a file has no date');
  for (const row of rowsOf(h)) assert.ok(row.title, 'a button with a title: ' + row.dataset.resultKey);
});

test('host text is text: markup, line breaks and a long path in a title, a path and an excerpt never make an element', async (t) => {
  const h = await open(t, { search: answer([chat({ title: '<b>Plan</b>\nB', excerpt: '<img src=x onerror=1> tokens' }), file({ path: 'a<i>/b&c/x<u>tokens.css' })]) });
  await ask(t, h, 'tokens');
  const [one, two] = rowsOf(h);
  assert.equal(one.querySelector('img, b'), null);
  assert.equal(textOf(one, '.team-result__where'), '<b>Plan</b> B', 'a one-line label');
  assert.equal(two.querySelector('i, u'), null);
  assert.equal(textOf(two, '.team-result__who'), 'a<i>/b&c');
  assert.equal(textOf(two, '.team-result__text'), 'x<u>tokens.css');
  assert.deepEqual(marks(two), ['tokens']);
});

test('the count carries "+" while the host has more; Load more asks `before` the last cursor, appends without duplicates, files stay last', async (t) => {
  const page = Array.from({ length: 3 }, (_v, i) => message(10 + i));
  let n = 0;
  const answers = [answer([...page, file()], { more: true, next_before: 'cur_1' }), answer([message(12), message(30), message(31)], { more: false, next_before: null })];
  const h = await open(t, { search: () => answers[n++] });
  await ask(t, h, 'tokens');
  assert.equal(heading(h), 'Results 4+');
  assert.equal(more(h).textContent.trim(), 'Load more');
  more(h).click();
  await micro();
  assert.deepEqual(searchCalls(h)[1], { team_id: OTHER, query: 'tokens', limit: 20, before: 'cur_1' });
  assert.equal(heading(h), 'Results 6');
  assert.equal(more(h), null);
  assert.deepEqual(rowsOf(h).map((el) => el.dataset.resultKey.split(':')[0]), ['message', 'message', 'message', 'message', 'message', 'file'], 'the dated rows, then the file');
  assert.equal(new Set(keysOf(h)).size, 6);
  pick(h, 'chats');
  await micro();
  assert.equal(Object.hasOwn(searchCalls(h)[2], 'before'), false, 'a kind starts from the first page');
});

test('the notes, verbatim: the footer, nothing found, and what the host ran out of time for', async (t) => {
  let result = answer([chat()]);
  const h = await open(t, { search: () => result });
  await ask(t, h, 'tokens');
  assert.equal(note(h), 'Newest first. Searched the projects and channels you can read.');
  result = answer([chat()], { partial: true });
  await ask(t, h, 'tokens two');
  assert.equal(note(h), 'Newest first. Searched the projects and channels you can read. Showing what was found so far. Narrow the search to see more.');
  result = answer([], { partial: true });
  await ask(t, h, 'tokens three');
  assert.equal(note(h), 'Nothing in channels, Project Chats, decisions or file names matches "tokens three". Showing what was found so far. Narrow the search to see more.');
  assert.equal(h.view.q('.team-results__note').getAttribute('aria-live'), 'polite');
});

test('a direct conversation keeps today\'s flow: `chatSearch` with its channel, no `search`, no kinds control', async (t) => {
  const dm = dmChannelId([DOT, ME]);
  const h = harness({ show: false, teams: [memberTeam()], answers: {
    chatOverview: overview({ channels: [chatChannel(), chatChannel({ channel_id: dm, kind: 'dm', participants: [DOT, ME].sort() })], members: CHAT_MEMBERS }),
    chatHistory: { ok: true, messages: [], has_more: false },
    chatSearch: { ok: true, matches: [{ channel_id: dm, message_id: msgId(1), seq: 1, root_id: null, author: { kind: 'member', member_id: DOT }, created_at: iso(3), excerpt: 'Message 1' }], next_cursor: null },
    search: answer(MIXED),
  } });
  t.after(h.restore);
  layout(h);
  h.cleanups.push(h.chat.use());
  h.showTab();
  await flush();
  h.view.q(`[data-team-channel="${dm}"]`).click();
  await flush();
  await elapse(SEARCH_WAIT_MS, () => type(h, 'message', searchField(h)));
  assert.equal(searchCalls(h).length, 0);
  assert.deepEqual(legacyCalls(h), [{ team_id: OTHER, query: 'message', limit: 20, channel_id: dm }]);
  assert.equal(kinds(h), null);
  assert.equal(h.view.q('.team-results__scope').textContent, 'In this conversation');
  assert.equal(rowsOf(h).length, 1);
  await elapse(SEARCH_WAIT_MS, async () => { h.view.q(`[data-team-channel="${CHAN}"]`).click(); await flush(); });
  assert.equal(searchCalls(h).length, 1, 'back in #team the box asks `search` again');
  assert.ok(kinds(h));
});

test('a host that cannot search (unsupported_operation) falls back to `chatSearch` for the session: no error, no kinds control, `search` asked once', async (t) => {
  const h = await open(t, { search: refusal('unsupported_operation'), chatSearch: { ok: true, matches: [{ channel_id: CHAN, message_id: msgId(1), seq: 1, root_id: null, author: { kind: 'member', member_id: DOT }, created_at: iso(3), excerpt: 'Message 1' }], next_cursor: null } });
  await ask(t, h, 'message');
  assert.equal(searchCalls(h).length, 1);
  assert.deepEqual(legacyCalls(h), [{ team_id: OTHER, query: 'message', limit: 20 }]);
  assert.equal(rowsOf(h).length, 1);
  assert.equal(kinds(h), null);
  assert.equal(heading(h), 'Messages 1');
  assert.equal(h.view.qa('.team-toast, .inv-toast').length, 0);
  assert.match(note(h), /^End of results\.$/);
  await ask(t, h, 'message again');
  assert.equal(searchCalls(h).length, 1, 'not asked again this session');
  assert.deepEqual(legacyCalls(h).map((p) => p.query), ['message', 'message again']);
});

test('an answer that is not a results list is not a unified answer: the old flow serves it', async (t) => {
  const h = await open(t, { search: { ok: true }, chatSearch: { ok: true, matches: [], next_cursor: null } });
  await ask(t, h, 'message');
  assert.equal(legacyCalls(h).length, 1);
  assert.match(note(h), /^No messages match "message"\./);
});

test('another refusal says its reason with Try again, which asks `search` again', async (t) => {
  let n = 0;
  const replies = [refusal('team_chat_cursor_invalid'), answer([chat()])];
  const h = await open(t, { search: () => replies[n++] });
  await ask(t, h, 'tokens');
  assert.equal(more(h).textContent.trim(), 'Try again');
  assert.equal(legacyCalls(h).length, 0, 'a refusal is not "unsupported"');
  more(h).click();
  await micro();
  assert.equal(searchCalls(h).length, 2);
  assert.equal(rowsOf(h).length, 1);
});

test('a kind chosen while another ask is out is the one drawn: the older answer is dropped', async (t) => {
  const gate = heldAnswers();
  const h = await open(t, { search: gate.answer });
  await ask(t, h, 'tokens');
  gate.release(answer(MIXED));
  await micro();
  pick(h, 'chats');
  pick(h, 'files');
  await micro();
  assert.deepEqual(gate.calls.map((p) => p.kinds || null), [null, ['chats']], 'one out at a time');
  gate.release(answer([chat()]));
  await micro();
  assert.deepEqual(gate.calls.map((p) => p.kinds || null), [null, ['chats'], ['files']]);
  gate.release(answer([file()]));
  await micro();
  assert.deepEqual(rowsOf(h).map((el) => el.dataset.resultKey.split(':')[0]), ['file']);
});

test('a malformed result is skipped, not drawn, and the rest are', async (t) => {
  const h = await open(t, { search: answer([null, { kind: 'chat' }, chat(), { ...file(), path: 7 }, 'x', message(4, { seq: 'four' }), file()]) });
  await ask(t, h, 'tokens');
  assert.deepEqual(rowsOf(h).map((el) => el.dataset.resultKey.split(':')[0]), ['chat', 'file']);
  assert.equal(heading(h), 'Results 2');
});

test('the arrow keys go through the rows of every kind as one list; the kinds control is not a stop for them', async (t) => {
  const h = await open(t, { search: answer(MIXED) });
  await ask(t, h, 'tokens');
  const list = rowsOf(h);
  key(h, searchField(h), 'ArrowDown');
  assert.equal(h.window.document.activeElement, list[0]);
  for (let i = 1; i < list.length; i += 1) {
    key(h, list[i - 1], 'ArrowDown');
    assert.equal(h.window.document.activeElement, list[i], 'row ' + i + ' (' + list[i].dataset.resultKey.split(':')[0] + ')');
  }
  for (let i = list.length - 2; i >= 0; i -= 1) key(h, list[i + 1], 'ArrowUp');
  key(h, list[0], 'ArrowUp');
  assert.equal(h.window.document.activeElement, searchField(h));
});

test('choosing a row of the control keeps its focus through the redraw', async (t) => {
  const h = await open(t, { search: (p) => answer(p.kinds ? [chat()] : MIXED) });
  await ask(t, h, 'tokens');
  const option = kinds(h).querySelector('[data-value=chats]');
  option.focus();
  pick(h, 'chats');
  await micro();
  assert.equal(h.window.document.activeElement.dataset.value, 'chats');
  assert.equal(h.window.document.activeElement.closest('.team-results__kinds'), kinds(h));
});

test('clearing the search resets the kind to All for the next query', async (t) => {
  const h = await open(t, { search: answer(MIXED) });
  await ask(t, h, 'tokens');
  pick(h, 'files');
  await micro();
  key(h, searchField(h), 'Escape');
  await ask(t, h, 'colours');
  assert.deepEqual(searchCalls(h).at(-1), { team_id: OTHER, query: 'colours', limit: 20 });
  assert.equal(kinds(h).querySelector('[aria-checked=true]').dataset.value, 'all');
});

test('the tab routes the three new intents to the notify module and a channel message to its jump', async (t) => {
  const h = await open(t, { search: answer([chat(), decision(), brief(), message(2), file()]) });
  const asked = [];
  const saved = globalThis.rendererTeamNotify;
  globalThis.rendererTeamNotify = { request: (intent) => { asked.push(intent); return true; } };
  t.after(() => { if (saved === undefined) delete globalThis.rendererTeamNotify; else globalThis.rendererTeamNotify = saved; });
  await ask(t, h, 'tokens');
  const [c, d, b, m, f] = rowsOf(h); // the file follows the dated rows
  for (const row of [c, d, b, f]) row.click();
  assert.deepEqual(asked, [
    { kind: 'conversation', teamId: OTHER, projectId: P1, sessionId: S1, messageId: 'turn_one' },
    { kind: 'project', teamId: OTHER, projectId: P1, view: 'settings', decisionId: 'dec_one' },
    { kind: 'project', teamId: OTHER, projectId: P1, view: 'settings', section: 'brain' },
    { kind: 'files', teamId: OTHER, projectId: P1, path: 'src/styles/tokens.css' },
  ]);
  m.click();
  await micro();
  assert.equal(asked.length, 4, 'a channel message goes to the channel jump, as today');
  assert.equal(m.getAttribute('aria-current'), 'true');
  assert.equal(rowsOf(h).filter((el) => el.getAttribute('aria-current') === 'true').length, 1);
});

// ---- createSearch mounted alone: the exact argument of onJump

function mount(t, results) {
  const dom = new JSDOM('<!doctype html><body><div id="host"><div id="search"></div><div id="lists"></div></div></body>', { url: 'https://jenny.invalid/', pretendToBeVisual: true });
  const saved = {};
  for (const name of ['window', 'document', 'inventory', 'inventoryTextField']) saved[name] = globalThis[name];
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.inventory = { actionButton: require('../renderer/inventory/action-button').actionButton || require('../renderer/inventory/action-button'), segmentedControl: require('../renderer/inventory/segmented-control') };
  globalThis.inventoryTextField = require('../renderer/inventory/text-field');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  delete require.cache[require.resolve('../renderer/team/renderer-team-search')];
  const searches = require('../renderer/team/renderer-team-search');
  const doc = dom.window.document;
  const jumped = [];
  const ctx = { online: true, direct: false, channelId: CHAN, channelTitleOf: (id) => id, author: (a) => ({ name: a && a.kind === 'jenny' ? 'Jenny' : 'Dot' }) };
  const search = searches.createSearch({ root: doc.getElementById('search'), lists: doc.getElementById('lists'), panel: doc.getElementById('host'), ctx: () => ctx, teamId: OTHER,
    call: async () => answer(results), hostWords: () => 'offline', onJump: (target) => jumped.push(target), onState: () => {} });
  t.after(() => {
    search.dispose();
    for (const name of Object.keys(saved)) { if (saved[name] === undefined) delete globalThis[name]; else globalThis[name] = saved[name]; }
    dom.window.close();
  });
  const input = doc.querySelector('.inv-text-field-control');
  input.value = 'tokens';
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  t.mock.timers.tick(300);
  return { doc, jumped, rows: () => [...doc.querySelectorAll('.team-result')] };
}

test('onJump gets the match for a channel message and the plain intent for each of the other four', async (t) => {
  const m = mount(t, [message(2, { root_id: msgId(1) }), chat(), decision(), brief(), file()]);
  await micro();
  m.rows().forEach((row) => row.click());
  assert.deepEqual(m.jumped, [
    { channel_id: CHAN, message_id: msgId(2), seq: 2, root_id: msgId(1), author: { kind: 'member', member_id: DOT }, created_at: message(2).at, excerpt: message(2).excerpt },
    { kind: 'conversation', teamId: OTHER, projectId: P1, sessionId: S1, messageId: 'turn_one' },
    { kind: 'project', teamId: OTHER, projectId: P1, view: 'settings', decisionId: 'dec_one' },
    { kind: 'project', teamId: OTHER, projectId: P1, view: 'settings', section: 'brain' },
    { kind: 'files', teamId: OTHER, projectId: P1, path: 'src/styles/tokens.css' },
  ]);
});
