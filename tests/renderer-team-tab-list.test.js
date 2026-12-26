'use strict';

// new-test-file: the Team list's own view (row 221 Wave 3, slice D: hide and show, one People list, foldable headings);
// renderer-team-tab.test.js (534 lines) and renderer-team-dm.test.js (587) have no room for these cases under the 600-line cap.
//
// Through the real tab, view, channels module, chat store and inventory over the harness bridge. This member is Dot.

const assert = require('node:assert/strict');
const test = require('node:test');

const prefs = require('../renderer/team/renderer-team-list-prefs');
const { dmChannelId } = require('../services/host/team-chat-schema');
const { TEAM, OTHER, ME, DOT, MAYA, CHAN, flush, pushed, memberTeam, harness, layout, chatChannel, chatMember, overview, heldAnswers } = require('./helpers/team-settings-harness');

const LENA = 'member_lena';
const ZED = 'member_zed';
const HOSTILE = '<img src=x onerror=alert(1)>';
const PEOPLE = [chatMember(ME, 'Olive Owner', { role: 'owner' }), chatMember(DOT, 'Dot'), chatMember(MAYA, 'Maya', { state: 'away' }),
  chatMember(LENA, 'Lena', { state: 'offline', last_seen_at: '2026-11-11T07:00:00.000Z' }), chatMember(ZED, HOSTILE, { state: 'offline' })];
const DM_OLIVE = dmChannelId([DOT, ME]);
const DM_THREE = dmChannelId([DOT, MAYA, LENA]);
const dmRow = (id, participants, over = {}) => chatChannel({ channel_id: id, kind: 'dm', participants: [...participants].sort(), ...over });

// The roster answer is empty so the people come from the chat's member list (with presence).
async function openList({ teams = [memberTeam()], channels = [chatChannel()], members = PEOPLE, answers = {} } = {}) {
  prefs.reset();
  const h = harness({ show: false, teams, answers: { members: { ok: true, members: [] }, chatOverview: overview({ channels, members }),
    chatHistory: { ok: true, messages: [], has_more: false }, ...answers } });
  layout(h);
  h.cleanups.push(h.chat.use(), prefs.reset);
  h.showTab();
  await flush();
  return h;
}
const shellOf = (h) => h.view.q('.team-shell');
const hideButton = (h) => h.view.q('.team-panel__head [data-team-tab-action="list-hide"]');
const showButton = (h) => h.view.q('[data-team-region="head"] [data-team-tab-action="list-show"]');
const personButton = (h, id) => h.view.q(`[data-team-people-list] [data-team-tab-action="person-message"][data-member-id="${id}"]`);
const headName = (h) => h.view.q('[data-team-region="head"] .team-head__name');
const sectionButton = (h, key) => h.view.q(`[data-team-tab-action="section-fold"][data-section="${key}"]`);
const rerender = async (h) => { await pushed(() => h.listeners.state({ teams: [memberTeam({ team_name: 'Renamed' })] })); };
const reload = async (h) => { prefs.reset(); h.tab.hideTeamTab(); h.showTab(); await flush(); };

// ---------------------------------------------------------------- 1. hide and show

test('hide the list: the shell says so, keeps it across a render, the main head starts with Show the list and has the focus; Show undoes it', async (t) => {
  const h = await openList();
  t.after(h.restore);
  const doc = h.window.document;
  assert.equal(shellOf(h).dataset.list, undefined);
  assert.equal(showButton(h), null, 'no Show button while the list is shown');
  assert.equal(hideButton(h).getAttribute('aria-label'), 'Hide the list');
  assert.equal(h.view.q('.team-panel__head').lastElementChild, hideButton(h), 'the hide button ends the list head');
  hideButton(h).click();
  assert.equal(shellOf(h).dataset.list, 'hidden');
  const head = h.view.q('[data-team-region="head"] .team-head');
  assert.equal(head.querySelector('.team-back').nextElementSibling, showButton(h), 'it comes right after Back');
  assert.equal(showButton(h).getAttribute('aria-label'), 'Show the list');
  assert.equal(doc.activeElement, showButton(h));
  await rerender(h);
  assert.equal(shellOf(h).dataset.list, 'hidden', 'a render keeps it');
  showButton(h).click();
  assert.equal(shellOf(h).dataset.list, undefined);
  assert.equal(showButton(h), null);
  assert.equal(doc.activeElement, hideButton(h), 'the focus goes to Hide the list');
});

test('hide the list is the member\'s own, per team, and comes back after the stored record is read again', async (t) => {
  const h = await openList();
  t.after(h.restore);
  hideButton(h).click();
  assert.equal(shellOf(h).dataset.list, 'hidden');
  await reload(h);
  assert.equal(shellOf(h).dataset.list, 'hidden', 'read back from storage');
  assert.equal(prefs.read(OTHER).hidden, true);
  assert.equal(prefs.read(TEAM).hidden, false, 'another team keeps its own list');
  showButton(h).click();
  await reload(h);
  assert.equal(shellOf(h).dataset.list, undefined);
});

// ---------------------------------------------------------------- 2. the connection

test('connected: no status row in the head, the switch button says the state; reconnecting and offline keep the status row and the plain words', async (t) => {
  const h = await openList();
  t.after(h.restore);
  const switcher = () => h.view.q('#teamTabSwitch');
  assert.equal(h.view.q('.team-panel__head .team-panel__host'), null);
  assert.equal(switcher().getAttribute('title'), 'Switch team · connected');
  assert.equal(switcher().getAttribute('aria-label'), 'Dot lab, connected, switch team');
  await pushed(() => h.listeners.state({ teams: [memberTeam({ state: 'reconnecting' })] }));
  assert.match(h.view.q('.team-panel__head .team-panel__host').textContent, /reconnecting/);
  assert.equal(switcher().getAttribute('title'), 'Switch team');
  assert.equal(switcher().getAttribute('aria-label'), 'Dot lab, switch team');
  await pushed(() => h.listeners.state({ teams: [memberTeam({ state: 'offline', since: Date.UTC(2026, 10, 9, 13, 20) })] }));
  assert.match(h.view.q('.team-panel__head .team-panel__host').textContent, /offline/);
  assert.equal(switcher().getAttribute('aria-label'), 'Dot lab, switch team');
});

// ---------------------------------------------------------------- 3. People

test('People: one heading with N online, one list with online and away first and offline after, your own row plain, the others a message button', async (t) => {
  const h = await openList();
  t.after(h.restore);
  const labels = h.view.qa('.team-people .team-panel__label');
  assert.equal(labels.length, 1);
  assert.equal(labels[0].querySelector('.team-label-fold > span:not(.inv-disclosure-chevron)').textContent, 'People');
  assert.equal(labels[0].querySelectorAll('.team-label-fold > .inv-disclosure-chevron').length, 1, 'one shared chevron, a direct child of the fold button');
  assert.equal(labels[0].querySelector('.team-panel__fact').textContent, '3 online');
  assert.equal(h.view.qa('.team-people ul').length, 1);
  assert.equal(h.view.q('[data-team-presence]'), null);
  assert.equal(h.view.qa('.team-people .team-panel__label').some((el) => /^(Online|Offline)/.test(el.textContent.trim())), false);
  const rows = h.view.qa('[data-team-people-list] > li');
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map((row) => row.dataset.off === 'true'), [false, false, false, true, true], 'online (and away) first, then offline');
  assert.deepEqual(rows.slice(0, 3).map((row) => row.querySelector('.team-row__name').textContent), ['Olive Owner', '⁨Dot⁩ (you)', 'Maya']);
  assert.deepEqual(rows.slice(0, 3).map((row) => row.querySelector('.team-dot').dataset.p), ['online', 'online', 'away']);
  assert.equal(rows[1].querySelector('button'), null, 'your own row is not a button');
  assert.ok(rows[1].classList.contains('team-row'));
  assert.equal(personButton(h, DOT), null);
  const olive = personButton(h, ME);
  assert.equal(olive.getAttribute('title'), 'Message Olive Owner');
  assert.equal(olive.getAttribute('aria-label'), 'Message Olive Owner, online');
  assert.equal(personButton(h, MAYA).getAttribute('aria-label'), 'Message Maya, away');
  assert.match(personButton(h, LENA).getAttribute('aria-label'), /^Message Lena, last seen /, 'offline is said in words');
  assert.equal(olive.disabled, false);
  assert.ok(olive.classList.contains('team-row') && olive.classList.contains('team-row--link'));
  assert.equal(olive.querySelector('.team-row__name').getAttribute('dir'), 'auto');
});

test('People: a hostile display name is text everywhere, never an element or an attribute', async (t) => {
  const h = await openList();
  t.after(h.restore);
  const zed = personButton(h, ZED);
  assert.equal(h.view.q('img'), null);
  assert.equal(zed.querySelector('.team-row__name').textContent, HOSTILE);
  assert.equal(zed.getAttribute('title'), 'Message ' + HOSTILE);
  assert.equal(zed.getAttribute('onerror'), null);
  assert.equal(h.view.q('[onerror]'), null);
});

test('People: a read-only member sees a row with no conversation yet disabled with its reason, and a row with one working', async (t) => {
  const h = await openList({ teams: [memberTeam({ role: 'read_only' })], channels: [chatChannel(), dmRow(DM_OLIVE, [DOT, ME])] });
  t.after(h.restore);
  const maya = personButton(h, MAYA);
  assert.equal(maya.disabled, true, 'greyed, never hidden');
  assert.equal(maya.getAttribute('title'), 'Read-only members cannot start a direct message.');
  const olive = personButton(h, ME);
  assert.equal(olive.disabled, false, 'an existing conversation works for everyone');
  assert.equal(olive.getAttribute('title'), 'Message Olive Owner');
  maya.click();
  await flush();
  assert.equal(h.sent('chatDmOpen').length, 0);
});

test('People before presence is known: the roster only, the number of people as the fact', async (t) => {
  const roster = [{ member_id: ME, display_name: 'Olive Owner', role: 'owner', state: 'active' }, { member_id: DOT, display_name: 'Dot', role: 'member', state: 'active' },
    { member_id: MAYA, display_name: 'Maya', role: 'member', state: 'active' }];
  let release = () => {};
  const h = await openList({ answers: { members: { ok: true, members: roster }, chatOverview: () => new Promise((resolve) => { release = resolve; }) } });
  // Answered at teardown so the store's 10 s call timeout does not hold the process open.
  t.after(async () => { release({ ok: false }); await flush(); h.restore(); });
  assert.equal(h.view.q('.team-people .team-panel__fact').textContent, '3');
  assert.equal(h.view.q('.team-people .team-dot'), null);
  assert.equal(h.view.qa('[data-team-people-list] > li').length, 3);
  assert.equal(personButton(h, ME).getAttribute('aria-label'), 'Message Olive Owner, status unknown', 'no presence read yet: said in words');
});

test('People and the shared GPUs sit together in one aside, drawn with no GPUs too', async (t) => {
  const h = await openList();
  t.after(h.restore);
  const aside = h.view.q('[data-team-region="lists"] > .team-aside');
  assert.ok(aside && aside.querySelector('.team-people'));
  assert.equal(aside.parentElement, h.view.q('[data-team-region="lists"]'));
});

// ---------------------------------------------------------------- 4. a person's row opens the conversation

test('a person with a listed conversation is shown with no host call', async (t) => {
  const h = await openList({ channels: [chatChannel(), dmRow(DM_OLIVE, [DOT, ME])] });
  t.after(h.restore);
  personButton(h, ME).click();
  await flush();
  assert.equal(h.sent('chatDmOpen').length, 0);
  assert.equal(h.view.q(`[data-team-channel="${DM_OLIVE}"]`).getAttribute('aria-current'), 'true');
  assert.equal(headName(h).textContent, 'Olive Owner');
});

test('a person with no conversation asks chatDmOpen with that one id and shows the answered conversation; a second click while it waits asks nothing', async (t) => {
  const gate = heldAnswers();
  const h = await openList({ answers: { chatDmOpen: gate.answer } });
  t.after(h.restore);
  personButton(h, MAYA).click();
  personButton(h, MAYA).click();
  await flush();
  assert.deepEqual(gate.calls, [{ team_id: OTHER, member_ids: [MAYA] }], 'one request at a time per person');
  gate.release({ ok: true, channel_id: dmChannelId([DOT, MAYA]) });
  await flush();
  assert.equal(headName(h).textContent, 'Maya');
  assert.equal(h.window.document.activeElement, h.view.q('.team-composer__input'), 'the composer has the focus');
});

test('a refused open says one sentence in the head and shows nothing else', async (t) => {
  const h = await openList({ answers: { chatDmOpen: { ok: false, error: { code: 'CMP-TEAM-0009', reason: 'team_chat_dm_members_invalid' } } } });
  t.after(h.restore);
  personButton(h, MAYA).click();
  await flush();
  assert.equal(h.view.qa('[data-team-head-note]').length, 1);
  assert.equal(h.view.q('[data-team-head-note]').textContent, 'Someone you picked is no longer on the team. Pick again.');
  assert.equal(headName(h).textContent, '#team');
});

// ---------------------------------------------------------------- 5. headings fold

test('Channels folds on its heading: the rows go, the plus and Overview stay, the unread sum is the pill and is said in its name; it survives a render and a reload', async (t) => {
  const h = await openList({ channels: [chatChannel({ unread: 3, mention: true })] });
  t.after(h.restore);
  const button = () => sectionButton(h, 'channels');
  assert.equal(button().getAttribute('aria-expanded'), 'true');
  assert.equal(h.view.qa('.team-channels [data-team-channel]').length, 1);
  button().click();
  assert.equal(button().getAttribute('aria-expanded'), 'false');
  assert.equal(h.window.document.activeElement, button(), 'the focus stays on the heading');
  assert.equal(h.view.q('.team-channels').dataset.folded, 'true');
  assert.equal(h.view.qa('.team-channels [data-team-channel]').length, 0);
  assert.ok(h.view.q('.team-channels [data-team-tab-action="channel-new"]'), 'the plus stays');
  assert.ok(h.view.q('[data-team-tab-action="overview"]'), 'Overview never folds');
  const pill = h.view.q('[data-team-section="channels"] .team-count');
  assert.equal(pill.textContent, '3');
  assert.equal(pill.dataset.mention, 'true');
  assert.equal(button().getAttribute('aria-label'), 'Unfold Channels, 3 unread');
  await rerender(h);
  assert.equal(button().getAttribute('aria-expanded'), 'false', 'a render keeps it');
  await reload(h);
  assert.equal(button().getAttribute('aria-expanded'), 'false', 'read back from storage');
  button().click();
  assert.equal(button().getAttribute('aria-expanded'), 'true');
  assert.equal(h.view.qa('.team-channels [data-team-channel]').length, 1);
  assert.equal(h.view.q('[data-team-section="channels"] .team-count'), null);
});

test('Direct messages folds the same way, with more than 99 unread said as such; People folds and keeps nothing but its heading', async (t) => {
  const h = await openList({ channels: [chatChannel(), dmRow(DM_OLIVE, [DOT, ME], { unread: 2 }), dmRow(DM_THREE, [DOT, MAYA, LENA], { unread: 99, unread_capped: true })] });
  t.after(h.restore);
  assert.equal(h.view.qa('.team-dm-row').length, 2);
  sectionButton(h, 'directs').click();
  assert.equal(h.view.qa('.team-dm-row').length, 0);
  assert.equal(h.view.q('[data-team-directs]').dataset.folded, 'true');
  assert.ok(h.view.q('[data-team-directs] [data-team-tab-action="dm-new"]'), 'the plus stays');
  assert.equal(h.view.q('[data-team-section="directs"] .team-count').textContent, '99+');
  assert.equal(sectionButton(h, 'directs').getAttribute('aria-label'), 'Unfold Direct messages, more than 99 unread');
  assert.equal(h.view.qa('.team-channels [data-team-channel]').length, 1, 'Channels is not folded');
  sectionButton(h, 'people').click();
  assert.equal(sectionButton(h, 'people').getAttribute('aria-expanded'), 'false');
  assert.equal(h.view.q('[data-team-people-list]'), null);
  assert.equal(h.view.q('[data-team-people]').dataset.folded, 'true');
  assert.equal(h.view.q('[data-team-section="people"] .team-count'), null, 'People carries no rolled-up mark');
  assert.equal(h.view.q('[data-team-section="people"] .team-panel__fact').textContent, '3 online');
  await reload(h);
  assert.equal(sectionButton(h, 'people').getAttribute('aria-expanded'), 'false');
  assert.equal(sectionButton(h, 'directs').getAttribute('aria-expanded'), 'false');
  assert.equal(sectionButton(h, 'projects'), null, 'a team with no project list read draws no Projects heading yet');
});

test('Projects is told whether its fold is on, from the stored record', async (t) => {
  const column = require('../renderer/team/renderer-team-project-column');
  const real = column.sectionHtml;
  const seen = [];
  column.sectionHtml = (pv, helpers) => { seen.push(helpers.folded); return real(pv, helpers); };
  t.after(() => { column.sectionHtml = real; });
  const h = await openList();
  t.after(h.restore);
  assert.equal(seen.at(-1), false);
  prefs.write(OTHER, { folds: { projects: true } });
  await rerender(h);
  assert.equal(seen.at(-1), true);
  assert.equal(typeof seen.at(-1), 'boolean');
});

// ---------------------------------------------------------------- 6. the view's pieces

test('channelRow with meta is a Jump to row: the word after the name, no pill, no muted glyph, never current; peopleRows stays plain', async (t) => {
  const h = harness({ show: false });
  t.after(h.restore);
  const view = require('../renderer/team/renderer-team-tab-view');
  const vm = { channelId: CHAN, channelName: () => 'team', team: { member_id: DOT }, lastSeen: () => '', presence: PEOPLE, people: null };
  const channel = chatChannel({ unread: 4, mention: true, notify: 'none' });
  const jump = view.channelRow(vm, channel, { meta: HOSTILE });
  assert.match(jump, /<span class="team-row__meta" dir="auto">&lt;img src=x onerror=alert\(1\)&gt;<\/span>/);
  assert.equal(/team-count|team-row__muted/.test(jump), false);
  assert.match(jump, /aria-current="false"/);
  assert.match(jump, /aria-label="#team"/);
  assert.match(view.channelRow(vm, channel), /team-count/, 'without meta it is the ordinary row');
  const rows = view.peopleRows({ ...vm, lastSeen: () => 'seen' });
  assert.equal(rows.length, 5);
  // 0a2ecddff / cc4a1561b: only the viewing member's own row carries a button, Change icon; no other row is a control.
  assert.deepEqual(rows.filter((row) => /<button/.test(row.html)).map((row) => row.key), [DOT]);
  assert.match(rows.find((row) => row.key === DOT).html, /data-team-action="ov-avatar"/);
  assert.match(rows[0].html, /data-ov-key="member_me"/);
});

// ---------------------------------------------------------------- the pieces together: widths, the waiting dot, "Jump to"

const projectHost = require('./helpers/team-project-renderer-host');
const press = (h, el, key) => el.dispatchEvent(new h.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const listVar = (h) => shellOf(h).style.getPropertyValue('--team-list-w');

test('the widths a member set come back onto the shell; the list edge sits after the list, moves by keys and saves; nothing set writes no style', async (t) => {
  const h = await openList();
  t.after(h.restore);
  const id = memberTeam().team_id;
  const panel = () => h.view.q('nav.team-panel');
  assert.equal(shellOf(h).getAttribute('style'), null, 'nothing set: the stylesheet has the widths');
  const grip = panel().nextElementSibling;
  assert.deepEqual([grip.className, grip.getAttribute('role'), grip.getAttribute('aria-label'), grip.getAttribute('aria-controls')], ['team-rail-grip', 'separator', 'Resize the list', panel().id]);
  assert.equal(h.view.qa('.team-shell > .team-rail-grip[data-side="end"]').length, 1, 'the right-hand column has its edge too');
  press(h, grip, 'ArrowRight');
  assert.deepEqual([listVar(h), prefs.read(id).width], ['304px', 304]);
  prefs.write(id, { side: 500 });
  await reload(h);
  assert.deepEqual([listVar(h), shellOf(h).style.getPropertyValue('--team-side-w')], ['304px', '500px'], 'read again from the stored record');
  assert.equal(h.view.qa('.team-rail-grip').length, 2, 'a frame made again has one edge each, not the old ones too');
  press(h, panel().nextElementSibling, 'Home');
  assert.deepEqual([listVar(h), prefs.read(id).width], ['', 288], 'Home: the list\'s own width');
});

test('a hidden list with approvals waiting: Show the list carries the dot and says the number, also in a project page\'s and a conversation\'s own head; it follows the number', async (t) => {
  prefs.reset();
  const { P1, S1, S2 } = projectHost;
  const { h, push } = await projectHost.openProjects();
  t.after(() => { h.restore(); prefs.reset(); });
  const show = () => h.view.q('.team-main [data-team-tab-action="list-show"]');
  push({ kind: 'activity', session_id: S1, running: false, approvals: 2 });
  push({ kind: 'activity', session_id: S2, running: false, approvals: 1 });
  await flush();
  hideButton(h).click();
  assert.equal(show().getAttribute('aria-label'), 'Show the list, 3 approvals waiting');
  assert.equal(show().getAttribute('title'), 'Show the list');
  assert.ok(show().querySelector('.status-dot--pending'), 'the amber dot');
  projectHost.projectRow(h, P1).click();
  await flush();
  assert.equal(h.view.q('[data-team-region="project"] .team-head .team-back').nextElementSibling, show(), 'the project page draws it after Back');
  push({ kind: 'activity', session_id: S1, running: false, approvals: 0 });
  await flush();
  assert.equal(show().getAttribute('aria-label'), 'Show the list, 1 approval waiting', 'the page\'s head follows the number');
  h.view.q(`[data-team-tab-action="conv-open"][data-session-id="${S2}"]`).click();
  await flush();
  assert.equal(h.view.q('[data-conv-region="head"] .team-back').nextElementSibling, show(), 'the conversation draws it after Back');
  assert.equal(h.view.qa('.team-conv--channel > .team-rail-grip[data-side="end"]').length, 1, 'the work panel has its drag edge');
  show().click();
  await flush();
  assert.equal(shellOf(h).dataset.list, undefined);
  assert.equal(show(), null, 'gone from the conversation\'s head with the list shown');
  assert.equal(h.window.document.activeElement, hideButton(h));
  hideButton(h).click();
  assert.equal(h.window.document.activeElement, show(), 'hidden from a conversation: the focus is on its Show the list, at once');
});

test('search: a name the list holds is under Jump to at once, as the list\'s own row; a channel\'s row is never current, a person\'s opens the conversation with them', async (t) => {
  const h = await openList({ answers: { chatDmOpen: { ok: true, channel_id: dmChannelId([DOT, MAYA]) } } });
  t.after(h.restore);
  const input = h.view.q('[data-team-region="search"] input');
  const type = (text) => { input.value = text; input.dispatchEvent(new h.window.Event('input', { bubbles: true })); };
  const rows = () => h.view.qa('.team-goto button');
  // Team-wide sidebar search (Ctrl+Shift+F, row 259 D4 A): asked for while the list is hidden, the list comes back and the field has the focus.
  hideButton(h).click();
  h.view.q('.team-composer__input').dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  assert.deepEqual([shellOf(h).dataset.list, prefs.read(memberTeam().team_id).hidden, h.window.document.activeElement === input], [undefined, false, true]);
  type('tea');
  assert.equal(h.view.q('.team-goto .team-panel__label').textContent, 'Jump to');
  assert.deepEqual(rows().map((row) => [row.dataset.teamChannel, row.querySelector('.team-row__meta').textContent, row.getAttribute('aria-current'), row.getAttribute('aria-label')]), [[CHAN, 'Channel', 'false', '#team, Channel']]);
  type('dot');
  assert.equal(h.view.q('.team-goto'), null, 'your own name is not a place to go');
  type('img');
  assert.equal(rows().length, 1, 'a hostile name is matched as text');
  assert.equal(h.view.q('.team-goto img, .team-goto [onerror]'), null);
  type('may');
  assert.deepEqual(rows().map((row) => [row.dataset.teamTabAction, row.dataset.memberId]), [['person-message', MAYA]]);
  rows()[0].click();
  await flush();
  assert.equal(h.sent('chatDmOpen').length, 1, 'the tab took the click on the row');
  assert.equal(headName(h).textContent, 'Maya');
});

test('a lost connection claims no presence: a plain number of people, unknown dots, "status unknown" in the column, the Overview and a direct row; it returns', async (t) => {
  const h = await openList({ channels: [chatChannel(), dmRow(DM_OLIVE, [DOT, ME])] });
  t.after(h.restore);
  const fact = () => h.view.q('.team-people .team-panel__fact').textContent;
  const dots = (selector) => h.view.qa(selector + ' .team-dot').map((el) => el.dataset.p);
  const names = () => h.view.qa('[data-team-people-list] .team-row__name').map((el) => el.textContent);
  const state = async (value) => { await pushed(() => h.listeners.state({ teams: [memberTeam({ state: value, since: 1 })] })); await flush(); };
  assert.equal(fact(), '3 online');
  const before = names();
  await state('offline');
  assert.equal(fact(), '5', 'the number of people, no "online" claim');
  assert.deepEqual(dots('[data-team-people-list]'), ['unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
  assert.deepEqual(dots('.team-dm-row'), ['unknown']);
  assert.equal(h.view.q('.team-dm-row .team-dot').title, 'status unknown');
  assert.match(personButton(h, ME).getAttribute('aria-label'), /status unknown$/);
  assert.equal(h.view.qa('[data-team-people-list] [data-off]').length, 0, 'nobody is drawn as offline either');
  assert.equal(h.view.qa('[data-team-people-list] .team-row__meta').some((el) => el.textContent === 'away'), false);
  const offlineOrder = names();
  assert.deepEqual([...offlineOrder].sort(), [...before].sort(), 'everyone stays listed');
  await state('offline');
  assert.deepEqual(names(), offlineOrder, 'in a stable order');
  h.view.click('[data-team-tab-action="overview"]');
  await flush();
  const rows = h.view.qa('.team-ov-people .team-row');
  assert.equal(rows.length, 5);
  assert.deepEqual(dots('.team-ov-people'), ['unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
  assert.ok(rows.every((row) => row.querySelector('.sr-only').textContent === ', status unknown'));
  await state('online');
  assert.equal(fact(), '3 online');
  assert.deepEqual(names(), before);
  assert.equal(dots('[data-team-people-list]').includes('unknown'), false);
});
