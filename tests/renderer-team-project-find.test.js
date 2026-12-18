'use strict';

// new-test-file: Find in a Team project conversation (row 175 item 8, decision D15) is a new surface: the find bar in the
// conversation head, the count over channel rows and Jenny's work together, the transcript popover that opens on a match
// in her work, the unloaded-history note. The sibling conversation suites are at or near the test-file line cap.

const test = require('node:test');
const assert = require('node:assert/strict');

const { S1, OTHER, DOT, MAYA, message, snapshot, flush } = require('./helpers/team-project-renderer-host');
const { mount, field } = require('./helpers/team-conversation-mount');

const T0 = Date.parse('2026-11-12T10:31:00.000Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const ask = (id, content, turn, by = DOT) => message(id, 'user', content, { author: { kind: 'member', member_id: by }, turn_id: turn, timestamp: at(0) });
const said = (id, content, turn, over = {}) => message(id, 'assistant', content, { kind: undefined, turn_id: turn, timestamp: at(1), ...over });
const toolUse = (id, turn, path) => message(id, 'assistant', 'read_file', { kind: 'tool_use', turn_id: turn, timestamp: at(2),
  tool_call: { call_id: 'call_' + id, tool_name: 'read_file', input_json: JSON.stringify({ path }), status: 'complete' } });
const toolResult = (id, turn, call, output) => message(id, 'tool', '', { kind: 'tool_result', turn_id: turn, timestamp: at(3),
  tool_result: { call_id: call, tool_name: 'read_file', output_text: output, is_error: false, duration_ms: 40 } });

// Two turns. "hero" is in u1, turn_1's reasoning, turn_1's tool output, turn_1's answer, u2 and turn_2's answer: six matches in reading order.
const TURNS = () => [ask('u1', 'Give me the hero line', 'turn_1'),
  said('a1', '', 'turn_1', { reasoning: { source: 'provider', entries: [{ id: 'r1', text: 'Think about the hero line options' }] } }),
  toolUse('t1', 'turn_1', 'src/hero.js'), toolResult('tr1', 'turn_1', 'call_t1', 'export const hero = "Less to click"'),
  said('a2', 'The hero is short.', 'turn_1'),
  ask('u2', 'Warmer hero please', 'turn_2', MAYA), said('a3', 'Come in, we are warm.', 'turn_2'), said('a4', 'Hero is warm now.', 'turn_2')];

const key = (m, el, name, over = {}) => el.dispatchEvent(new m.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...over }));
const click = (m, el) => el.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));
const bar = (m) => m.q('.team-head .chat-search-bar');
const input = (m) => m.q('.chat-search-bar-input');
const count = (m) => m.q('.chat-search-bar-count').textContent;
const typeFind = (m, text) => { input(m).value = text; input(m).dispatchEvent(new m.window.Event('input', { bubbles: true })); };

test('Ctrl+F opens find in a project conversation: the field takes the title\'s place, takes the focus, and a second Ctrl+F selects it', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: TURNS() }) } });
  await flush();
  assert.equal(bar(m), null, 'closed: no field');
  assert.ok(m.q('.team-head [data-project-action="find"]'), 'the magnifier ends the head');
  key(m, field(m), 'f', { ctrlKey: true });
  assert.ok(bar(m), 'the local chat\'s own find bar is in the head');
  assert.equal(m.q('.team-head').hasAttribute('data-find-open'), true);
  assert.equal(m.window.document.activeElement, input(m), 'the field has the focus');
});

// jsdom has no CSS Custom Highlight API: a Map and a Highlight that keeps its ranges, as tests/renderer-chat-search-highlight.test.js does.
function withHighlights(m) {
  m.window.CSS = { highlights: new Map() };
  m.window.Highlight = class { constructor(...ranges) { this.ranges = ranges; this.priority = 0; } };
  return m.window.CSS.highlights;
}
const painted = (registry, name) => (registry.get(name) ? registry.get(name).ranges.map((r) => r.toString()) : []);
const popRows = (m) => [...m.root.querySelectorAll('[id$="teamTurnPop"] .reasoning-row-block, [id$="teamTurnPop"] .tool-call-row')];
const openRows = (m) => popRows(m).filter((el) => el.classList.contains('expanded') || el.getAttribute('data-expanded') === 'true').map((el) => (el.classList.contains('tool-call-row') ? 'tool' : 'reason'));

test('the count covers channel rows and Jenny\'s work in reading order; Enter walks them, a match in her work opens the popover with only that row open and the field keeps the focus', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: TURNS() }) } });
  const registry = withHighlights(m);
  await flush();
  key(m, field(m), 'f', { ctrlKey: true });
  typeFind(m, 'hero');
  assert.equal(count(m), '1 of 6', 'u1, the reasoning, the tool output, the answer, u2, the second answer');
  assert.equal(m.q('[id$="teamTurnPop"]'), null, 'the first match is a message: no popover');
  assert.deepEqual(painted(registry, 'chat-search-current'), ['hero'], 'the current match is painted');
  assert.equal(painted(registry, 'chat-search-match').length, 4, 'the four matches in the rows shown are painted (the work\'s are not drawn yet)');
  let said = 0;
  m.root.addEventListener('team:work-panel', () => { said += 1; });
  key(m, input(m), 'Enter');
  assert.equal(count(m), '2 of 6');
  assert.equal(m.q('[id$="teamTurnPop"]').dataset.turnId, 'turn_1', 'her work opens on that turn');
  assert.equal(said, 1, 'a jump into her work opens the panel as "Details" does: the Team tab closes Files (row 221 C5)');
  assert.deepEqual(openRows(m), ['reason'], 'only the matching row is open');
  assert.equal(m.window.document.activeElement, input(m), 'the focus stays in the field');
  assert.deepEqual(painted(registry, 'chat-search-current'), ['hero'], 'the current match is inside the popover now');
  key(m, input(m), 'Enter');
  assert.equal(count(m), '3 of 6');
  assert.deepEqual(openRows(m), ['tool'], 'the next row opens and the first one shuts');
  assert.equal(m.window.document.activeElement, input(m));
  key(m, input(m), 'Enter');
  assert.equal(count(m), '4 of 6', 'her answer in the channel');
  assert.ok(m.q('[id$="teamTurnPop"]'), 'stepping to a message leaves the popover open');
  key(m, input(m), 'Enter', { shiftKey: true });
  assert.equal(count(m), '3 of 6', 'Shift+Enter goes back');
  key(m, input(m), 'F3');
  assert.equal(count(m), '4 of 6', 'F3 goes on from the field');
  assert.equal(painted(registry, 'chat-search-match').length > 4, true, 'the popover\'s own copy of the prompt, the row and the answer is painted too');
});

test('the options: match case and whole word narrow the count; a word is Unicode-aware', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'Hero heroes ÉCOLE école', 'turn_1'), said('a1', 'Done', 'turn_1')] }) } });
  withHighlights(m);
  await flush();
  key(m, field(m), 'f', { ctrlKey: true });
  typeFind(m, 'hero');
  assert.equal(count(m), '1 of 2');
  click(m, m.q('.chat-search-bar-toggle-word'));
  assert.equal(count(m), '1 of 1', 'whole word leaves "heroes" out');
  click(m, m.q('.chat-search-bar-toggle-case'));
  assert.equal(count(m), 'No matches', '"Hero" is not "hero" with match case on');
  typeFind(m, 'école');
  click(m, m.q('.chat-search-bar-toggle-case'));
  assert.equal(count(m), '1 of 2', 'case-insensitive over non-ASCII letters');
});

test('Esc closes find and keeps the query and an open popover; opening again shows the words; the magnifier opens it too', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: TURNS() }) } });
  const registry = withHighlights(m);
  await flush();
  click(m, m.q('[data-project-action="find"]'));
  assert.ok(bar(m), 'the magnifier opens it');
  typeFind(m, 'hero');
  key(m, input(m), 'Enter');
  assert.ok(m.q('[id$="teamTurnPop"]'));
  key(m, input(m), 'Escape');
  assert.equal(bar(m), null, 'closed');
  assert.equal(m.q('.team-head').hasAttribute('data-find-open'), false);
  assert.ok(m.q('[id$="teamTurnPop"]'), 'the popover stays open');
  assert.equal(registry.get('chat-search-match'), undefined, 'nothing is painted any more');
  assert.equal(m.window.document.activeElement, m.q('[data-project-action="find"]'), 'the focus goes back to the magnifier');
  key(m, field(m), 'f', { ctrlKey: true });
  assert.equal(input(m).value, 'hero', 'the words were kept');
  assert.equal(count(m), '2 of 6', 'and the place');
});

test('Ctrl+F with text selected seeds the field', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: TURNS() }) } });
  withHighlights(m);
  await flush();
  const text = m.q('.team-msg[data-message-id="u2"] .team-msg__text');
  const range = m.window.document.createRange();
  range.selectNodeContents(text);
  m.window.getSelection().removeAllRanges();
  m.window.getSelection().addRange(range);
  key(m, field(m), 'f', { ctrlKey: true });
  assert.equal(input(m).value, 'Warmer hero please');
  assert.equal(count(m), '1 of 1');
});

test('history not loaded: a "+" on the count, a quiet line when the oldest match is passed or nothing matches, one Load earlier page that keeps the place and the focus', async (t) => {
  const older = snapshot({ messages: [ask('u0', 'The old hero idea', 'turn_0'), said('a0', 'A hero from before', 'turn_0')], has_more: false });
  const m = mount(t, { open: (p) => (p.before_message_id ? { ok: true, snapshot: older } : { ok: true, snapshot: snapshot({ messages: TURNS(), has_more: true, next_before_message_id: 'u1' }) }) });
  withHighlights(m);
  await flush();
  key(m, field(m), 'f', { ctrlKey: true });
  typeFind(m, 'nothing like this');
  assert.equal(count(m), 'No matches');
  assert.equal(m.q('.team-find-note').textContent.replace(/\s+/g, ' ').trim(), 'Searched the 4 messages shown. Load earlier to search further. Load earlier');
  typeFind(m, 'hero');
  assert.equal(count(m), '1 of 6+', 'the "+" says there may be more');
  assert.equal(m.q('.team-find-note'), null, 'no line while matches are still to step through');
  key(m, input(m), 'Enter', { shiftKey: true });
  assert.equal(count(m), '1 of 6+', 'back from the first match stays on it');
  assert.ok(m.q('.team-find-note'), 'and says why it stops');
  assert.equal(m.sent('conversationOpen').length, 1, 'nothing loads by itself');
  click(m, m.q('.team-find-note [data-find-action="earlier"]'));
  await flush();
  assert.deepEqual(m.sent('conversationOpen').pop(), { team_id: OTHER, session_id: S1, before_message_id: 'u1' }, 'one page, through the conversation\'s own path');
  assert.equal(count(m), '3 of 8', 'the place is kept: the same match, two older ones before it, and no "+"');
  assert.equal(m.q('.team-find-note'), null);
  assert.equal(m.window.document.activeElement, input(m), 'the focus is back in the field');
});

test('rows the reader opened by hand shut when find opens one; a row that is not drawn leaves the popover as it was', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: TURNS() }) } });
  withHighlights(m);
  await flush();
  click(m, m.q('.team-steps__more[data-turn-id="turn_1"]'));
  for (const toggle of m.root.querySelectorAll('[id$="teamTurnPop"] [data-tool-row-toggle]')) click(m, toggle);
  assert.deepEqual(openRows(m), ['tool'], 'opened by hand');
  key(m, field(m), 'f', { ctrlKey: true });
  typeFind(m, 'hero');
  key(m, input(m), 'Enter');
  assert.deepEqual(openRows(m), ['reason'], 'only the matching row is open');
  assert.equal(m.q('[id$="teamTurnPop"]').dataset.turnId, 'turn_1');
});

test("the Team tab sends Ctrl+F to the open conversation's find and to its own search everywhere else", () => {
  const { createTabFocus } = require('../renderer/team/renderer-team-tab-focus');
  const calls = [];
  const tab = (project) => createTabFocus({ container: () => ({}), live: () => ({}), frame: () => ({ project }), openMenu() {}, focusSearch: () => calls.push('search') });
  const press = () => ({ key: 'f', ctrlKey: true, preventDefault: () => calls.push('prevent'), target: null });
  tab({ openFind: () => { calls.push('find'); return true; } }).onKeydown(press());
  tab({ focusTarget() {} }).onKeydown(press());
  tab(null).onKeydown(press());
  assert.deepEqual(calls, ['prevent', 'find', 'prevent', 'search', 'prevent', 'search']);
});

test('F1: a new query paints once, not twice; matches are counted from text and the count stops at 5000+', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'a '.repeat(6000), 'turn_1'), said('a1', 'Done', 'turn_1')] }) } });
  const registry = withHighlights(m);
  await flush();
  key(m, field(m), 'f', { ctrlKey: true });
  let sets = 0;
  const set = registry.set.bind(registry);
  registry.set = (...args) => { sets += 1; return set(...args); };
  typeFind(m, 'a');
  assert.equal(sets, 2, 'one paint (all and current), not two');
  assert.equal(count(m), '1 of 5000+');
  assert.equal(painted(registry, 'chat-search-match').length, 5000, 'at most 5000 ranges are painted');
});

test('F2: a conversation holding only its newest messages shows "+" and says so, with no Load earlier button (F2)', async (t) => {
  const pairs = Array.from({ length: 200 }, (_, i) => [ask('u' + i, 'note ' + i, 'turn_' + i), said('a' + i, 'ok', 'turn_' + i)]).flat();
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: pairs, has_more: true, next_before_message_id: 'u0' }) } });
  withHighlights(m);
  await flush();
  key(m, field(m), 'f', { ctrlKey: true });
  typeFind(m, 'zzz');
  assert.equal(count(m), 'No matches');
  assert.equal(m.q('.team-find-note').textContent.trim(), 'Searched the newest messages held here. Older ones are not in this view.');
  assert.equal(m.q('.team-find-note [data-find-action="earlier"]'), null, 'nothing to load: the view cannot hold more');
  typeFind(m, 'note');
  assert.equal(count(m), '1 of 200+');
});

test('G1: the count and the painted ranges agree: a match whose last character is on no text segment is neither counted nor painted', async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'cat and cat', 'turn_1'), said('a1', 'Done', 'turn_1')] }) } });
  const registry = withHighlights(m);
  await flush();
  // The real walker, except that the visible text of the first message has a gap: its last character is behind no segment.
  const real = require('../renderer/chat/renderer-chat-search-highlight');
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'rendererChatSearchHighlight');
  const before = globalThis.rendererChatSearchHighlight;
  globalThis.rendererChatSearchHighlight = { ...real, collectSearchableText(el) {
    const out = real.collectSearchableText(el);
    return out.text === 'cat and cat' ? { text: out.text, segments: [{ node: out.segments[0].node, start: 0, end: 9 }] } : out;
  } };
  t.after(() => { if (had) globalThis.rendererChatSearchHighlight = before; else delete globalThis.rendererChatSearchHighlight; });
  key(m, field(m), 'f', { ctrlKey: true });
  typeFind(m, 'cat');
  assert.equal(count(m), '1 of 1', 'only the match that can be painted is counted');
  assert.deepEqual(painted(registry, 'chat-search-match'), ['cat'], 'one range is painted');
  key(m, input(m), 'Enter');
  assert.equal(count(m), '1 of 1', 'stepping wraps on the one match');
  assert.deepEqual(painted(registry, 'chat-search-current'), ['cat'], 'and the current match is painted');
  assert.equal(painted(registry, 'chat-search-match').length, 1);
});

// 2026-11-29: the count read a tool row's output while the current match was looked up in the whole row, so it landed on the
// file path in the row's header; a reasoning row's one-line summary took matches from its body the same way.
test("G2: a match in Jenny's work is the one painted where that text is drawn, not one in the row's summary or a tool's input", async (t) => {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'Give me the line', 'turn_1'),
    said('a1', '', 'turn_1', { reasoning: { source: 'provider', entries: [{ id: 'r1', text: 'Think about the **he**ro line `hero` options' }] } }),
    toolUse('t1', 'turn_1', 'src/hero.js'), toolResult('tr1', 'turn_1', 'call_t1', 'export const hero = "Less to click"'), said('a2', 'Short.', 'turn_1')] }) } });
  const registry = withHighlights(m);
  await flush();
  key(m, field(m), 'f', { ctrlKey: true });
  typeFind(m, 'hero');
  const current = () => registry.get('chat-search-current').ranges[0];
  const inside = (selector) => Boolean(current() && current().startContainer.parentElement.closest(selector));
  assert.equal(count(m), '1 of 3', 'two in the reasoning, one in the tool output; the path src/hero.js is not counted');
  assert.equal(inside('.reasoning-row-panel-body'), true, 'the first is in the reasoning as written, not its one-line summary');
  key(m, input(m), 'Enter');
  assert.equal(inside('.reasoning-row-panel-body code'), true, 'the second is the code span');
  key(m, input(m), 'Enter');
  assert.equal(count(m), '3 of 3', 'the count holds once the rows are drawn');
  assert.equal(inside('.tool-call-output'), true, 'the tool match is in its output, not the path in the header or the input');
  assert.equal(current().toString(), 'hero');
});

// 2026-11-29: a tool row shows ten lines and 10,000 characters of a long output. A match past that was counted from the
// saved text and had no highlight; the row's Show more did nothing in this popover (the local chat's handler is not here).
test("G3: a match past what a long tool output shows opens the output in full and is painted; Show more works by hand", async (t) => {
  const long = Array.from({ length: 400 }, (_, i) => 'line ' + i + ' filler filler filler filler').join('\n') + '\nneedle at the end';
  assert.ok(long.length > 10000);
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'Read it', 'turn_1'),
    toolUse('t1', 'turn_1', 'src/a.js'), toolResult('tr1', 'turn_1', 'call_t1', long), said('a2', 'The needle is last.', 'turn_1')] }) } });
  const registry = withHighlights(m);
  await flush();
  key(m, field(m), 'f', { ctrlKey: true });
  typeFind(m, 'needle');
  const output = () => m.q('[id$="teamTurnPop"] .tool-call-output');
  assert.equal(count(m), '1 of 2', 'the output and the answer');
  assert.equal(output().getAttribute('data-detail-clamped'), 'false', 'the output is opened in full');
  assert.equal(output().textContent.length, long.length);
  assert.deepEqual(painted(registry, 'chat-search-current'), ['needle']);
  assert.ok(registry.get('chat-search-current').ranges[0].startContainer.parentElement.closest('.tool-call-output'), 'the current match is in the output');
  const more = () => m.q('[id$="teamTurnPop"] [data-tool-detail-toggle]');
  click(m, more());
  assert.deepEqual([output().getAttribute('data-detail-clamped'), more().getAttribute('aria-expanded')], ['true', 'false'], 'Show less shuts it');
  click(m, more());
  assert.deepEqual([output().getAttribute('data-detail-clamped'), more().getAttribute('aria-expanded')], ['false', 'true'], 'Show more opens it');
});

// A row can draw its text another way than it was saved (JSON laid out over lines here): the saved text holds a match the
// drawn text does not. Opening the row holds the count to what it draws and the place moves on, forward or back.
test('G4: a match a work row cannot draw leaves the count when the row opens, and stepping passes it in both directions', async (t) => {
  const query = '"needle","x"';
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'List ' + query, 'turn_1'),
    message('t2', 'assistant', 'list_directory', { kind: 'tool_use', turn_id: 'turn_1', timestamp: at(2),
      tool_call: { call_id: 'call_t2', tool_name: 'list_directory', input_json: JSON.stringify({ path: 'src' }), status: 'complete' } }),
    message('tr2', 'tool', '', { kind: 'tool_result', turn_id: 'turn_1', timestamp: at(3),
      tool_result: { call_id: 'call_t2', tool_name: 'list_directory', output_text: JSON.stringify({ a: 1, list: ['needle', 'x'] }), is_error: false, duration_ms: 40 } }),
    said('a2', 'It holds ' + query + ' and no more.', 'turn_1')] }) } });
  const registry = withHighlights(m);
  await flush();
  key(m, field(m), 'f', { ctrlKey: true });
  typeFind(m, query);
  assert.equal(count(m), '1 of 3', 'the question, the saved output, the answer');
  key(m, input(m), 'Enter');
  assert.equal(count(m), '2 of 2', 'the row draws the JSON over lines: its match is gone and the place is the answer');
  assert.ok(m.q('[id$="teamTurnPop"] .tool-call-output').textContent.includes('"needle",\n'), 'drawn over lines');
  assert.deepEqual(painted(registry, 'chat-search-current'), [query], 'the answer is the current match');
  key(m, input(m), 'Enter');
  assert.equal(count(m), '1 of 2', 'on to the question, with no stop on a match that is not there');
  // A changed option reads the saved text again; going back onto the row from the answer lands on the question.
  click(m, m.q('.chat-search-bar-toggle-case'));
  assert.equal(count(m), '1 of 3');
  key(m, input(m), 'Enter', { shiftKey: true });
  assert.equal(count(m), '3 of 3', 'back from the first is the last');
  key(m, input(m), 'Enter', { shiftKey: true });
  assert.equal(count(m), '1 of 2', 'back past the row to the question');
  assert.deepEqual(painted(registry, 'chat-search-current'), [query]);
});

test('G5: a work row that draws more matches than its saved text holds gains them, and going back enters it at its last', async (t) => {
  const query = ': 1';
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages: [ask('u1', 'What is x: 1 about?', 'turn_1'),
    message('t2', 'assistant', 'list_directory', { kind: 'tool_use', turn_id: 'turn_1', timestamp: at(2),
      tool_call: { call_id: 'call_t2', tool_name: 'list_directory', input_json: JSON.stringify({ path: 'src' }), status: 'complete' } }),
    message('tr2', 'tool', '', { kind: 'tool_result', turn_id: 'turn_1', timestamp: at(3),
      tool_result: { call_id: 'call_t2', tool_name: 'list_directory', output_text: JSON.stringify({ note: 'x: 1', x: 1 }), is_error: false, duration_ms: 40 } }),
    said('a2', 'It is x: 1 there.', 'turn_1')] }) } });
  const registry = withHighlights(m);
  await flush();
  key(m, field(m), 'f', { ctrlKey: true });
  typeFind(m, query);
  assert.equal(count(m), '1 of 3', 'the question, the saved output (once), the answer');
  key(m, input(m), 'Enter', { shiftKey: true });
  assert.equal(count(m), '3 of 3', 'back from the first is the answer');
  key(m, input(m), 'Enter', { shiftKey: true });
  assert.equal(count(m), '3 of 4', 'the row draws "x": 1 too: back from the answer is the row\'s last match');
  assert.deepEqual(painted(registry, 'chat-search-current'), [query]);
  key(m, input(m), 'Enter', { shiftKey: true });
  assert.equal(count(m), '2 of 4', 'then its first, with no second count of the row');
});

test('RC-06: Project Find searches open side-thread replies, highlights and navigates to them, and clears when closed', async (t) => {
  const m = mount(t, {
    open: { ok: true, snapshot: snapshot({
      messages: [message('tm1', 'user', 'Main message mentions shared_token', { kind: 'team_message', author: { kind: 'member', member_id: DOT }, timestamp: at(0) })],
      threads: [{ root_id: 'tm1', root_kind: 'message', reply_count: 1, last_reply_at: at(5) }],
    }) },
    answers: {
      conversationThreadRead: () => ({ ok: true, rev: 1, thread: {
        root_id: 'tm1', root_kind: 'message', reply_count: 1, last_reply_at: at(5),
        replies: [{ id: 'thr_rc06', author: { kind: 'member', member_id: MAYA }, created_at: at(5), text: 'Reply holds side_only_rc06 and shared_token' }],
      } }),
    },
  });
  const registry = withHighlights(m);
  await flush();

  // Open the side-thread on tm1.
  click(m, m.q('[data-message-id="tm1"] .team-thread-link'));
  await flush();
  assert.equal(m.q('[data-col-pane="thread"]').hidden, false, 'side-thread pane is open');
  assert.ok(m.q('[data-col-pane="thread"] .team-msg__text').textContent.includes('side_only_rc06'));

  // Search for a word that exists ONLY in the side-thread reply.
  key(m, field(m), 'f', { ctrlKey: true });
  typeFind(m, 'side_only_rc06');
  assert.equal(count(m), '1 of 1', 'finds unique side-thread reply term');
  assert.deepEqual(painted(registry, 'chat-search-current'), ['side_only_rc06']);
  assert.ok(registry.get('chat-search-current').ranges[0].startContainer.parentElement.closest('[data-col-pane="thread"]'), 'current highlight is inside side-thread pane');

  // Search for a term present in both main log and side-thread; F3 steps cleanly from main to side-thread.
  typeFind(m, 'shared_token');
  assert.equal(count(m), '1 of 2');
  key(m, input(m), 'F3');
  assert.equal(count(m), '2 of 2', 'F3 navigates onto side-thread match');
  assert.ok(registry.get('chat-search-current').ranges[0].startContainer.parentElement.closest('[data-col-pane="thread"]'));

  // Closing the side panel rescans immediately and removes side-thread matches & highlights.
  click(m, m.q('[data-col-action="close"]'));
  await flush();
  assert.equal(count(m), '1 of 1', 'side-thread match disappears once panel closes');
  assert.equal(painted(registry, 'chat-search-match').length, 1);
  typeFind(m, 'side_only_rc06');
  assert.equal(count(m), 'No matches');
  assert.deepEqual(painted(registry, 'chat-search-match'), []);
});
