'use strict';

// Row 259 (Wave 2 Slice 2D): D4 A inline Channel/DM Ctrl+F Find bar, Ctrl+Shift+F Team search,
// Channel Thread resize grip, Jump-to DMs, Sidebar People/GPU/Switcher/Section menus, and Team tab wiring.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const channelFindMod = require('../renderer/team/renderer-team-channel-find');
const manifest = require('../renderer/shell/renderer-settings-script-manifest');
const prefs = require('../renderer/team/renderer-team-list-prefs');
const { dmChannelId } = require('../services/host/team-chat-schema');
const {
  OTHER, ME, DOT, MAYA, CHAN, flush, msgId, message, memberTeam, harness, layout, openChat,
  chatChannel, chatMember, overview, key, menu, searchField,
} = require('./helpers/team-settings-harness');
const projectHost = require('./helpers/team-project-renderer-host');

const LENA = 'member_lena';
const DM_OLIVE = dmChannelId([DOT, ME]);
const DM_GROUP = dmChannelId([DOT, MAYA, LENA]);

function installHighlights(win) {
  const store = new Map();
  class StubHighlight {
    constructor(...ranges) { this.ranges = ranges; this.priority = 0; }
  }
  win.CSS = { highlights: store };
  win.Highlight = StubHighlight;
  return store;
}

function makeStandalone(t, texts = ['Alpha beta alpha', 'Gamma ALPHA beta', 'beta-test beta']) {
  const dom = new JSDOM('<!doctype html><body><button id="opener">Open</button><div id="mount" hidden></div><div id="scroll"></div></body>', { url: 'https://jenny.invalid/' });
  const { window } = dom;
  const doc = window.document;
  const highlights = installHighlights(window);
  const scrollEl = doc.getElementById('scroll');
  const mountEl = doc.getElementById('mount');
  const opener = doc.getElementById('opener');
  const scrolled = [];
  const addMsg = (id, text) => {
    const row = doc.createElement('div');
    row.className = 'team-msg';
    row.dataset.messageId = id;
    const body = doc.createElement('div');
    body.className = 'team-msg__text';
    const p = doc.createElement('p');
    p.textContent = text;
    p.scrollIntoView = () => { scrolled.push(id); };
    body.appendChild(p);
    row.appendChild(body);
    scrollEl.appendChild(row);
    return row;
  };
  texts.forEach((text, i) => addMsg('msg_' + (i + 1), text));
  let closedCount = 0;
  const find = channelFindMod.createChannelFind({
    mountEl,
    scrollEl,
    onClose: (prev) => { closedCount += 1; if (prev && prev.focus) prev.focus(); },
  });
  t.after(() => { find.dispose(); dom.window.close(); });
  const input = () => mountEl.querySelector('.chat-search-bar-input');
  const count = () => mountEl.querySelector('.chat-search-bar-count').textContent;
  const type = (value) => { input().value = value; input().dispatchEvent(new window.Event('input', { bubbles: true })); };
  const press = (el, k, init = {}) => { const e = new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }); el.dispatchEvent(e); return e; };
  return { window, doc, highlights, mountEl, scrollEl, opener, scrolled, addMsg, find, input, count, type, press, closed: () => closedCount };
}

test('createChannelFind: open, match count, CSS.highlights, Aa/ab toggles, Enter/F3 stepping, Esc focus restore, and refresh', (t) => {
  const m = makeStandalone(t);
  m.opener.focus();
  assert.equal(m.find.isOpen(), false);
  assert.equal(m.mountEl.hidden, true);

  assert.equal(m.find.open(), true);
  assert.equal(m.find.isOpen(), true);
  assert.equal(m.mountEl.hidden, false);
  assert.equal(m.doc.activeElement, m.input());

  m.type('alpha');
  assert.equal(m.count(), '1 of 3');
  assert.equal(m.highlights.get('chat-search-match').ranges.length, 3);
  assert.equal(m.highlights.get('chat-search-current').ranges.length, 1);
  assert.equal(m.highlights.get('chat-search-current').priority, 1);
  assert.equal(m.scrollEl.querySelector('[data-find-current="true"]').dataset.messageId, 'msg_1');
  assert.equal(m.scrolled.at(-1), 'msg_1');

  // Enter & F3 step forward; Shift+Enter & Shift+F3 step backward wrapping around.
  m.press(m.input(), 'Enter');
  assert.equal(m.count(), '2 of 3');
  m.press(m.input(), 'F3');
  assert.equal(m.count(), '3 of 3');
  assert.equal(m.scrollEl.querySelector('[data-find-current="true"]').dataset.messageId, 'msg_2');
  m.press(m.input(), 'F3');
  assert.equal(m.count(), '1 of 3', 'wraps to start');
  m.press(m.input(), 'F3', { shiftKey: true });
  assert.equal(m.count(), '3 of 3', 'wraps to end');
  m.press(m.input(), 'Enter', { shiftKey: true });
  assert.equal(m.count(), '2 of 3');

  // Case-sensitive (Aa) toggle narrows "alpha" to the 1 lowercase occurrence.
  m.mountEl.querySelector('.chat-search-bar-toggle-case').click();
  assert.equal(m.count(), '1 of 1');
  m.mountEl.querySelector('.chat-search-bar-toggle-case').click();
  assert.equal(m.count(), '1 of 3');

  // Whole-word (ab) toggle on "beta" skips "beta-test" only when hyphenated? Hyphen is non-word, so check "bet".
  m.type('bet');
  assert.equal(m.count(), '1 of 4');
  m.mountEl.querySelector('.chat-search-bar-toggle-word').click();
  assert.equal(m.count(), 'No matches');
  m.mountEl.querySelector('.chat-search-bar-toggle-word').click();
  assert.equal(m.count(), '1 of 4');

  // Live refresh picks up newly appended messages.
  m.addMsg('msg_4', 'another bet here');
  m.find.refresh();
  assert.equal(m.count(), '1 of 5');

  // Esc closes, clears highlights & data-find-current, hides host, and restores focus.
  m.press(m.input(), 'Escape');
  assert.equal(m.find.isOpen(), false);
  assert.equal(m.mountEl.hidden, true);
  assert.equal(m.highlights.has('chat-search-match'), false);
  assert.equal(m.highlights.has('chat-search-current'), false);
  assert.equal(m.scrollEl.querySelector('[data-find-current]'), null);
  assert.equal(m.closed(), 1);
  assert.equal(m.doc.activeElement, m.opener);
});

test('createChannelFind: seeds query from single-line selection inside scrollEl and ignores multiline selections', (t) => {
  const m = makeStandalone(t, ['Hello Gamma world', 'Second line']);
  const p = m.scrollEl.querySelector('p');
  const range = m.doc.createRange();
  range.setStart(p.firstChild, 6);
  range.setEnd(p.firstChild, 11);
  const sel = m.window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);

  m.find.open();
  assert.equal(m.input().value, 'Gamma');
  assert.equal(m.count(), '1 of 1');
  m.find.close();

  // Explicit empty seed does not overwrite with selection; multiline selection is ignored.
  const multi = m.doc.createRange();
  multi.selectNodeContents(m.scrollEl);
  sel.removeAllRanges();
  sel.addRange(multi);
  m.find.open('');
  assert.equal(m.input().value, 'Gamma', 'previous query preserved when no new seed');
});

test('D4 A tab integration: Ctrl+F opens inline Channel Find, F3 steps, Ctrl+Shift+F focuses Team sidebar search, header button toggles Find', async (t) => {
  const { h } = await openChat({ messages: [message(1, { text: 'Find target one' }), message(2, { text: 'Find target two' })] });
  t.after(h.restore);
  const highlights = installHighlights(h.window);
  const headerBtn = () => h.view.q('[data-team-region="head"] [data-team-tab-action="search"]');
  assert.equal(headerBtn().getAttribute('title'), 'Find in channel (Ctrl+F)');

  const composer = h.view.q('.team-composer__input');
  composer.focus();
  key(h, composer, 'f', { ctrlKey: true });
  const findHost = h.view.q('.team-find-host');
  assert.equal(findHost.hidden, false, 'Ctrl+F opens inline channel find');
  const findInput = findHost.querySelector('.chat-search-bar-input');
  assert.equal(h.window.document.activeElement, findInput);
  assert.notEqual(h.window.document.activeElement, searchField(h));

  findInput.value = 'target';
  findInput.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  assert.equal(findHost.querySelector('.chat-search-bar-count').textContent, '1 of 2');
  assert.equal(highlights.get('chat-search-match').ranges.length, 2);

  // F3 from outside the bar (e.g. composer) steps inline find.
  composer.focus();
  key(h, composer, 'F3');
  assert.equal(findHost.querySelector('.chat-search-bar-count').textContent, '2 of 2');
  key(h, composer, 'F3', { shiftKey: true });
  assert.equal(findHost.querySelector('.chat-search-bar-count').textContent, '1 of 2');

  // Clicking the header button closes inline find when already open, and re-opens it when closed.
  headerBtn().click();
  assert.equal(findHost.hidden, true);
  headerBtn().click();
  assert.equal(findHost.hidden, false);

  // Ctrl+Shift+F focuses Team-wide sidebar search.
  key(h, composer, 'F', { ctrlKey: true, shiftKey: true });
  assert.equal(h.window.document.activeElement, searchField(h));
});

test('Channel Thread resize grip: shell end sideGrip activates for aside.team-thread and persists --team-side-w', async (t) => {
  prefs.reset();
  const { h } = await openChat({
    messages: [message(1, { reply_count: 1, text: 'Root message' })],
    answers: { chatThread: { ok: true, root: message(1, { reply_count: 1, text: 'Root message' }), replies: [message(2, { thread_root_id: msgId(1), text: 'Reply' })], has_more: false } },
  });
  t.after(() => { h.restore(); prefs.reset(); });
  const grip = h.view.q('.team-shell > .team-rail-grip[data-side="end"]');
  assert.ok(grip, 'shell has end-side resize grip');

  // Without thread or preview open, ArrowLeft does nothing.
  grip.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
  assert.equal(h.view.q('.team-shell').style.getPropertyValue('--team-side-w'), '');

  // Open channel thread -> data-thread="side" enables the resize grip.
  h.view.q('[data-team-msg-action="reply"]').click();
  await flush();
  const thread = h.view.q('aside.team-thread');
  assert.ok(thread, 'thread drawer is open');
  assert.equal(h.view.q('.team-shell').dataset.thread, 'side');
  thread.getBoundingClientRect = () => ({ width: 340, height: 600, top: 0, left: 0, right: 340, bottom: 600 });

  const ev = new h.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true });
  grip.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, true);
  assert.equal(h.view.q('.team-shell').style.getPropertyValue('--team-side-w'), '356px');
  assert.equal(prefs.read(OTHER).side, 356);
});

test('Jump-to includes 1:1 DMs and group DMs without duplicating 1:1 person rows', async (t) => {
  const people = [chatMember(ME, 'Olive Owner', { role: 'owner' }), chatMember(DOT, 'Dot'), chatMember(MAYA, 'Maya'), chatMember(LENA, 'Lena')];
  const channels = [
    chatChannel(),
    chatChannel({ channel_id: DM_OLIVE, kind: 'dm', participants: [DOT, ME].sort() }),
    chatChannel({ channel_id: DM_GROUP, kind: 'dm', participants: [DOT, MAYA, LENA].sort() }),
  ];
  const h = harness({ show: false, teams: [memberTeam()], answers: { members: { ok: true, members: [] }, chatOverview: overview({ channels, members: people }) } });
  layout(h);
  h.cleanups.push(h.chat.use());
  h.showTab();
  await flush();
  t.after(h.restore);

  const input = searchField(h);
  const searchFor = (q) => { input.value = q; input.dispatchEvent(new h.window.Event('input', { bubbles: true })); };
  const gotoButtons = () => h.view.qa('.team-goto button');

  searchFor('Olive');
  assert.equal(gotoButtons().length, 1, '1:1 DM with Olive appears once (not duplicated with person row)');
  assert.equal(gotoButtons()[0].dataset.teamChannel, DM_OLIVE);
  assert.equal(gotoButtons()[0].querySelector('.team-row__meta').textContent, 'Direct message');

  searchFor('Lena');
  const lenaRows = gotoButtons();
  assert.equal(lenaRows.some((b) => b.dataset.teamChannel === DM_GROUP), true, 'group DM found by participant name');
  assert.equal(lenaRows.some((b) => b.dataset.teamTabAction === 'person-message' && b.dataset.memberId === LENA), true, 'person without 1:1 DM still offered');

  // Clicking the group DM opens it and shows DM-specific find tooltip.
  lenaRows.find((b) => b.dataset.teamChannel === DM_GROUP).click();
  await flush();
  assert.equal(h.view.q('[data-team-region="head"] [data-team-tab-action="search"]').getAttribute('title'), 'Find in conversation (Ctrl+F)');
});

test('Sidebar right-click menus: Team Switcher, GPU rows (single & multi-model + Sharing settings), People rows, and Section headers', async (t) => {
  const M1 = 'qwen4-35b-a3b';
  const M2 = 'gemma-4-12b';
  const nodeOwn = { node_id: 'node_own_aaaaaaaaaa', member_id: DOT, label: 'Tower', online: true, paused: false, busy_slots: 0, slots: 1, models: [{ name: M1 }, { name: M2 }] };
  const nodeOther = { node_id: 'node_oth_bbbbbbbbbb', member_id: ME, label: 'Studio', online: true, paused: false, busy_slots: 0, slots: 1, models: [{ name: M1 }] };
  const sharing = { team_id: OTHER, state: 'idle', serving_since: null, models: [M1], engine: 'llama-server', node_id: nodeOwn.node_id };
  const members = [chatMember(ME, 'Olive Owner', { role: 'owner' }), chatMember(DOT, 'Dot')];
  const h = harness({ show: false, teams: [memberTeam()], answers: {
    members: { ok: true, members: [] },
    chatOverview: overview({ channels: [chatChannel()], members }),
    status: { ok: true, teams: [memberTeam()], sharing, pools: { [OTHER]: { nodes: [nodeOwn, nodeOther], team_model: null, automatic_model: M1 } } },
  } });
  layout(h);
  h.cleanups.push(h.chat.use());
  h.showTab();
  await flush();
  t.after(h.restore);

  const rclick = (el) => {
    const ev = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 });
    el.dispatchEvent(ev);
    return ev;
  };
  const values = () => [...menu(h).querySelectorAll('[role="menuitem"]')].map((el) => el.dataset.value);

  // 1. Team switcher right-click opens switcher menu.
  assert.equal(rclick(h.view.q('#teamTabSwitch')).defaultPrevented, true);
  assert.ok(h.window.document.querySelector('.inv-context-menu.team-switch-menu'));
  key(h, h.window.document.activeElement, 'Escape');

  // 2. Own GPU row with 2 models -> submenu Copy model name, Copy PC name, Sharing settings.
  const gpuRows = h.view.qa('[data-team-tab-action="gpu"]');
  assert.equal(rclick(gpuRows[0]).defaultPrevented, true);
  assert.deepEqual(values(), ['copy-model', 'copy-pc', 'share-settings']);
  menu(h).querySelector('[data-value="copy-model"]').click();
  const sub = h.window.document.querySelector('.inv-context-menu--sub');
  assert.deepEqual([...sub.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent.trim()), [M1, M2]);
  sub.querySelector('[data-value="copy-model-1"]').click();
  await flush();
  assert.equal(h.copied.at(-1), M2);

  // Other GPU row with 1 model -> direct Copy model name, Copy PC name, NO Sharing settings.
  assert.equal(rclick(gpuRows[1]).defaultPrevented, true);
  assert.deepEqual(values(), ['copy-model', 'copy-pc']);
  menu(h).querySelector('[data-value="copy-pc"]').click();
  await flush();
  assert.equal(h.copied.at(-1), 'Olive Owner’s Studio');

  // 3. People rows: other member gets Message + Copy name; own row gets Copy name only.
  const oliveRow = h.view.q('[data-team-tab-action="person-message"][data-member-id="' + ME + '"]');
  assert.equal(rclick(oliveRow).defaultPrevented, true);
  assert.deepEqual(values(), ['message', 'copy-name']);
  menu(h).querySelector('[data-value="copy-name"]').click();
  await flush();
  assert.equal(h.copied.at(-1), 'Olive Owner');

  const ownRow = [...h.view.qa('[data-team-people-list] > li')].find((li) => li.classList.contains('team-row--member'));
  assert.equal(rclick(ownRow).defaultPrevented, true);
  assert.deepEqual(values(), ['copy-name']);
  key(h, h.window.document.activeElement, 'Escape');

  // 4. Section headers: Channels gets Collapse section + New channel; People gets Collapse section only.
  const chanFold = h.view.q('[data-team-tab-action="section-fold"][data-section="channels"]');
  assert.equal(rclick(chanFold).defaultPrevented, true);
  assert.deepEqual(values(), ['collapse-section', 'channel-new']);
  menu(h).querySelector('[data-value="collapse-section"]').click();
  assert.equal(h.view.q('[data-team-tab-action="section-fold"][data-section="channels"]').getAttribute('aria-expanded'), 'false');
  assert.equal(rclick(h.view.q('[data-team-tab-action="section-fold"][data-section="channels"]')).defaultPrevented, true);
  assert.deepEqual(values(), ['expand-section', 'channel-new']);
  key(h, h.window.document.activeElement, 'Escape');

  const peopleFold = h.view.q('[data-team-tab-action="section-fold"][data-section="people"]');
  peopleFold.focus();
  key(h, peopleFold, 'F10', { shiftKey: true });
  assert.deepEqual(values(), ['collapse-section']);
  key(h, h.window.document.activeElement, 'Escape');
});

test('Tab wiring: Project Chat right-click includes Export conversation, fallback selection menu mounts, and manifest registers lazy files before team-tab', async (t) => {
  const tabScripts = manifest.teamTab.map(([src]) => src);
  const findIdx = tabScripts.indexOf('renderer/team/renderer-team-channel-find.js');
  const sideIdx = tabScripts.indexOf('renderer/team/renderer-team-sidebar-menus.js');
  const tabIdx = tabScripts.indexOf('renderer/team/renderer-team-tab.js');
  assert.ok(findIdx >= 0 && findIdx < tabIdx, 'channel-find registered before renderer-team-tab.js');
  assert.ok(sideIdx >= 0 && sideIdx < tabIdx, 'sidebar-menus registered before renderer-team-tab.js');

  const { h } = await projectHost.openProjects();
  t.after(h.restore);
  const convRow = h.view.q('[data-conv-row]');
  convRow.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }));
  await flush();
  assert.ok(menu(h).querySelector('[data-value="export"]'), 'Project Chat right-click menu offers Export conversation…');
  key(h, h.window.document.activeElement, 'Escape');

  // Team fallback menu opens on a link outside message rows and cleans up on hideTeamTab().
  const link = h.window.document.createElement('a');
  link.href = 'https://example.com/team-doc';
  link.textContent = 'Team doc';
  h.view.q('.team-main').appendChild(link);
  const ev = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 30, clientY: 30 });
  link.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, true);
  assert.ok(h.window.document.querySelector('.inv-context-menu.team-context-fallback-menu'));
  h.tab.hideTeamTab();
  // After hideTeamTab(), listeners are disposed.
  const evAfter = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 30, clientY: 30 });
  link.dispatchEvent(evAfter);
  assert.equal(evAfter.defaultPrevented, false);
});

test('RC-04: Channel Thread Ctrl+F searches open thread replies and clears matches when the thread closes', async (t) => {
  const { h } = await openChat({
    messages: [message(1, { reply_count: 1, text: 'Root message in main channel' })],
    answers: { chatThread: { ok: true, root: message(1, { reply_count: 1, text: 'Root message in main channel' }),
      replies: [message(2, { thread_root_id: msgId(1), text: 'Reply contains unique_thread_token_rc04' })], has_more: false } },
  });
  t.after(h.restore);
  h.view.q('[data-team-msg-action="reply"]').click();
  await flush();
  const threadComposer = h.view.q('aside.team-thread .team-composer__input');
  assert.ok(threadComposer, 'thread composer mounted');
  threadComposer.focus();

  key(h, threadComposer, 'f', { ctrlKey: true });
  const findInput = h.view.q('.team-find-host .chat-search-bar-input');
  assert.ok(findInput, 'Ctrl+F from thread composer opens Channel Find');
  findInput.value = 'unique_thread_token_rc04';
  findInput.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  assert.equal(h.view.q('.team-find-host .chat-search-bar-count').textContent, '1 of 1', 'finds reply-only match inside thread');
  const replyRow = h.view.q('aside.team-thread .team-msg[data-find-current="true"]');
  assert.ok(replyRow && replyRow.textContent.includes('unique_thread_token_rc04'), 'marks reply row inside thread drawer');

  // Closing the thread rescans and clears the thread-only match.
  h.view.q('aside.team-thread [data-team-thread-action="close"]').click();
  await flush();
  assert.equal(h.view.q('aside.team-thread'), null);
  assert.equal(h.view.q('.team-find-host .chat-search-bar-count').textContent, 'No matches', 'thread matches disappear after closing');
});

test('RC-05: F3 and Shift+F3 from the focused Find input advance exactly once for both 2 and 3 matches', async (t) => {
  const { h } = await openChat({
    messages: [
      message(1, { text: 'alpha beta one' }),
      message(2, { text: 'alpha beta two' }),
      message(3, { text: 'beta three' }),
    ],
  });
  t.after(h.restore);
  const composer = h.view.q('.team-composer__input');
  key(h, composer, 'f', { ctrlKey: true });
  const findInput = h.view.q('.team-find-host .chat-search-bar-input');
  const count = () => h.view.q('.team-find-host .chat-search-bar-count').textContent;
  findInput.focus();

  // 2 matches: F3 must step 1 -> 2 -> 1 (not 1 -> 1!), Shift+F3 must step 1 -> 2.
  findInput.value = 'alpha';
  findInput.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  assert.equal(count(), '1 of 2');
  key(h, findInput, 'F3');
  assert.equal(count(), '2 of 2', 'F3 from focused Find input advances once (not twice)');
  key(h, findInput, 'F3');
  assert.equal(count(), '1 of 2');
  key(h, findInput, 'F3', { shiftKey: true });
  assert.equal(count(), '2 of 2', 'Shift+F3 from focused Find input steps back once');

  // 3 matches: F3 steps 1 -> 2 -> 3, Shift+F3 steps 3 -> 2.
  findInput.value = 'beta';
  findInput.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  assert.equal(count(), '1 of 3');
  key(h, findInput, 'F3');
  assert.equal(count(), '2 of 3');
  key(h, findInput, 'F3');
  assert.equal(count(), '3 of 3');
  key(h, findInput, 'F3', { shiftKey: true });
  assert.equal(count(), '2 of 3');
});
