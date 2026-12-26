'use strict';

// The Chats list: Jenny's chat, projects that fold and one line for each chat, which keep their place under live
// updates. Also the project filter and its older chats, and New chat. Search over the list: remote-pwa-chat-search.test.js.
// new-test-file: keyed list behaviour of the Chats stop; remote-pwa-pair.test.js would pass 600 lines with it.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createChatsView } = require('../../renderer/remote/views/chats-view');
const { createApp } = require('../../renderer/remote/app');

const NOW = Date.parse('2026-12-09T12:00:00Z');
const PROJECTS = [{ project_id: 'p1', name: 'Tax notes' }, { project_id: 'p2', name: 'Garden' }];

function chat(id, patch = {}) {
  return {
    session_id: id, project_id: 'project_general', title: `Chat ${id}`, updated_at: '2026-12-09T10:00:00Z', run_mode: 'ask', model: '',
    is_running: false, waiting_count: 0, is_primary_jenny: false, last_message_preview: `Preview ${id}`, ...patch,
  };
}

// A new array of new objects with the same values, as a `sessions.list` answer delivers them.
const refreshed = (rows) => rows.map((row) => ({ ...row }));

// Timers that run only when the test says.
function manualTimers() {
  const waiting = new Map();
  let next = 0;
  return {
    setTimer: (fn, ms) => { next += 1; waiting.set(next, { fn, ms }); return next; },
    clearTimer: (id) => { waiting.delete(id); },
    waits: () => [...waiting.values()].map((timer) => timer.ms),
    run: () => { for (const [id, timer] of [...waiting]) { waiting.delete(id); timer.fn(); } },
  };
}

function mount({ rows = [], loaded = true, cursor = null, projects = [], command } = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div id="pair"></div><div id="host"></div></div></body>');
  const doc = dom.window.document;
  const writes = [];
  const state = createRemoteState({ storage: { getItem: () => null, setItem: (key) => writes.push(key), removeItem() {} } });
  state.set({
    sessions: rows, sessionsLoaded: loaded, sessionsNextCursor: cursor, bootstrap: { projects },
  });
  const transport = { command: async (operation, params) => (command ? command(operation, params) : {}) };
  const timers = manualTimers();
  const opened = [];
  // The header's pair of round buttons, as app.js adds a view's own button to it.
  const nav = {
    place: () => w.place, go: (...args) => opened.push(args), back() {}, refresh: async () => {}, setHeader: ({ trailing }) => doc.getElementById('pair').prepend(trailing),
  };
  const host = doc.getElementById('host');
  const w = {
    doc, dom, state, host, timers, opened, transport, writes, place: 'chats',
    q: (selector) => doc.querySelector(selector),
    all: (selector) => [...doc.querySelectorAll(selector)],
    row: (id) => doc.querySelector(`[data-session-id="${id}"]`),
    head: (id) => doc.querySelector(`[data-group-id="${id}"]`),
    // Says which control is missing instead of crashing on it.
    tap(selector) {
      const node = doc.querySelector(selector);
      assert.ok(node, `missing ${selector}`);
      node.click();
    },
    pick(id) {
      w.tap('[data-action="filter"]');
      w.tap(`[data-filter-project="${id}"]`);
    },
    mountView() {
      w.view = createChatsView({ state, transport, nav, jt, now: () => NOW, ...timers });
      w.view.mount(host);
    },
    remount() {
      w.view.unmount();
      host.textContent = '';
      w.mountView();
    },
  };
  w.mountView();
  return w;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 5); });
const idsOf = (nodes) => nodes.map((node) => node.getAttribute('data-session-id'));
const textsOf = (nodes) => nodes.map((node) => node.textContent);
const activityIn = (node) => node?.querySelector('[data-activity]')?.getAttribute('data-activity') || '';

test('an identical refresh leaves every chat row and group in the document', () => {
  const rows = [chat('run', { is_running: true }), chat('a'), chat('b', { project_id: 'p1' })];
  const w = mount({ rows, projects: PROJECTS });
  const nodes = w.all('.rp-group, .rp-group__head, [data-session-id]');
  assert.equal(nodes.length, 7, 'two groups, their headers and three rows');
  w.state.set({ sessions: refreshed(rows) });
  assert.deepEqual(w.all('.rp-group, .rp-group__head, [data-session-id]'), nodes);
});

test('a changed row is swapped in place, a new one is added and a removed one goes, and the rest keep their nodes', () => {
  const rows = [chat('a', { updated_at: '2026-12-09T11:00:00Z' }), chat('b'), chat('c', { updated_at: '2026-12-09T09:00:00Z' })];
  const w = mount({ rows });
  const [a, b] = [w.row('a'), w.row('b')];
  w.row('b').focus();
  w.state.set({ sessions: [rows[0], { ...rows[1], title: 'New words' }, chat('d', { updated_at: '2026-12-09T08:00:00Z' })] });
  assert.equal(w.row('a'), a);
  assert.notEqual(w.row('b'), b);
  assert.match(w.row('b').textContent, /New words/);
  assert.equal(w.doc.activeElement, w.row('b'), 'focus stays on the row that was swapped');
  assert.equal(w.row('c'), null);
  assert.deepEqual(idsOf(w.all('[data-session-id]')), ['a', 'b', 'd']);
});

// ---- projects that fold ----

const grouped = () => [
  chat('jenny', { is_primary_jenny: true, project_id: 'p1', updated_at: '2026-12-01T10:00:00Z' }),
  chat('g1', { updated_at: '2026-12-09T08:00:00Z' }),
  chat('t1', { project_id: 'p1', updated_at: '2026-12-09T07:00:00Z' }),
  chat('t2', { project_id: 'p1', updated_at: '2026-12-09T11:00:00Z' }),
  chat('u1', { project_id: 'gone', updated_at: '2026-12-09T06:00:00Z' }),
];

test('Jenny\'s chat comes first, then one group for each project, ordered by its newest chat, with titles only', () => {
  const w = mount({ rows: grouped(), projects: PROJECTS });
  assert.deepEqual(textsOf(w.all('.rp-group__name')), ['Tax notes', 'General', 'Untitled project']);
  assert.deepEqual(idsOf(w.all('[data-session-id]')), ['jenny', 't2', 't1', 'g1', 'u1']);
  const jenny = w.row('jenny');
  assert.equal(jenny.closest('.rp-group'), null);
  assert.ok(jenny.querySelector('.rp-chatrow__mark img.rp-jenny--row'));
  assert.equal(jenny.querySelector('.rp-row__title').textContent, 'Jenny');
  assert.equal(w.row('g1').querySelector('.rp-chatrow__mark').childNodes.length, 0, 'a quiet chat has an empty mark');
  assert.ok(w.row('g1').querySelector('.rp-row__when').textContent);
  assert.equal(w.row('t1').querySelector('.rp-row__fact'), null);
  assert.doesNotMatch(w.row('t1').textContent, /Preview|Tax notes/);
  assert.equal(w.head('p1').getAttribute('aria-expanded'), 'true');
});

test('when General is the only group there is no header: the chats just follow Jenny\'s row', () => {
  const rows = [chat('a'), chat('jenny', { is_primary_jenny: true })];
  const w = mount({ rows, projects: PROJECTS });
  assert.deepEqual(idsOf(w.all('[data-session-id]')), ['jenny', 'a']);
  assert.equal(w.q('.rp-group__head'), null);
  const a = w.row('a');
  w.state.set({ sessions: [...rows, chat('t', { project_id: 'p1' })] });
  assert.ok(w.head('project_general'), 'a second group brings the headers');
  assert.equal(w.row('a'), a);
  w.state.set({ sessions: rows });
  assert.equal(w.q('.rp-group__head'), null);
  assert.equal(w.row('a'), a);
});

test('a group folds and opens, stays folded after leaving and coming back, and nothing is stored', () => {
  const w = mount({ rows: grouped(), projects: PROJECTS });
  const writes = w.writes.length;
  w.tap('[data-group-id="p1"]');
  assert.equal(w.head('p1').getAttribute('aria-expanded'), 'false');
  assert.equal(w.row('t1'), null, 'a folded group keeps no rows');
  assert.ok(w.row('g1'));
  w.remount();
  assert.equal(w.head('p1').getAttribute('aria-expanded'), 'false');
  assert.equal(w.row('t1'), null);
  w.tap('[data-group-id="p1"]');
  assert.ok(w.row('t1'));
  assert.equal(w.writes.length, writes);
  w.tap('[data-group-id="p1"]');
  w.state.set({ session: { transport: 'loopback_https' } });
  w.remount();
  assert.ok(w.row('t1'), 'a new sign-in starts with every group open');
});

test('a folded group shows that one of its chats waits or runs', () => {
  const rows = grouped();
  const w = mount({ rows, projects: PROJECTS });
  w.tap('[data-group-id="p1"]');
  const head = w.head('p1');
  assert.equal(activityIn(head), '');
  w.state.set({ sessions: rows.map((row) => (row.session_id === 't1' ? { ...row, is_running: true } : row)) });
  assert.equal(activityIn(head), 'tool');
  w.state.set({ sessions: rows.map((row) => (row.project_id === 'p1' ? { ...row, is_running: true, waiting_count: row.session_id === 't2' ? 1 : 0 } : row)) });
  assert.equal(activityIn(head), 'approve', 'waiting wins');
  assert.match(head.textContent, /Waiting on you/);
  assert.equal(head.querySelector('.rp-sprite').compareDocumentPosition(head.querySelector('.rp-group__chev')), 4, 'before the chevron');
  w.tap('[data-group-id="p1"]');
  assert.equal(activityIn(head), '', 'the rows say it once the group is open');
});

test('a running or waiting chat shows Jenny at work in its row, in words too', () => {
  const w = mount({
    rows: [
      chat('jenny', { is_primary_jenny: true, is_running: true }),
      chat('run', { is_running: true }),
      chat('wait', { is_running: true, waiting_count: 1 }),
    ],
  });
  assert.equal(activityIn(w.row('run')), 'tool');
  assert.equal(w.row('run').querySelector('.rp-sr').textContent, 'Working');
  assert.equal(activityIn(w.row('wait')), 'approve');
  assert.equal(w.row('wait').querySelector('.rp-sr').textContent, 'Waiting on you');
  assert.equal(activityIn(w.row('jenny')), 'tool');
  assert.equal(w.row('jenny').querySelector('img'), null, 'the sprite stands in place of her picture');
});

test('a chat that goes from running to quiet keeps every other row, its group and the focus', () => {
  const rows = [chat('run', { is_running: true }), chat('a'), chat('t', { project_id: 'p1' })];
  const w = mount({ rows, projects: PROJECTS });
  const others = [w.row('a'), w.row('t'), w.head('p1'), w.head('project_general')];
  assert.ok(others.every(Boolean), 'two rows under two group headers');
  w.row('run').focus();
  w.state.set({ sessions: [chat('run'), rows[1], rows[2]] });
  assert.deepEqual([w.row('a'), w.row('t'), w.head('p1'), w.head('project_general')], others);
  assert.equal(activityIn(w.row('run')), '');
  assert.equal(w.doc.activeElement, w.row('run'));
});

test('a group that moves above another takes its rows with it and keeps the focus on its header', () => {
  const rows = [chat('a', { updated_at: '2026-12-09T11:00:00Z' }), chat('t', { project_id: 'p1' })];
  const w = mount({ rows, projects: PROJECTS });
  const [head, row] = [w.head('p1'), w.row('t')];
  assert.ok(head, 'the project has a group header');
  head.focus();
  w.state.set({ sessions: [rows[0], { ...rows[1], updated_at: '2026-12-09T11:30:00Z' }] });
  assert.deepEqual(textsOf(w.all('.rp-group__name')), ['Tax notes', 'General']);
  assert.equal(w.head('p1'), head);
  assert.equal(w.doc.activeElement, head);
  assert.notEqual(w.row('t'), null);
  assert.equal(w.row('t').querySelector('.rp-row__title').textContent, row.querySelector('.rp-row__title').textContent);
});

test('before the chats arrive the list shows their shape, which gives way to the list or the empty line', () => {
  const loading = mount({ loaded: false });
  assert.equal(loading.q('[data-role="status"]').textContent, 'Loading…');
  loading.state.set({ sessions: [chat('a')], sessionsLoaded: true });
  assert.equal(loading.q('.rp-skel'), null);
  assert.ok(loading.row('a'));
  const empty = mount({ loaded: false });
  empty.state.set({ sessions: [], sessionsLoaded: true });
  assert.equal(empty.q('.rp-skel'), null);
  assert.match(empty.q('.rp-empty').textContent, /No chats yet/);
});

test('Show offers the projects in a sheet; picking one shows only its group, and Show all ends it', () => {
  const rows = [chat('a', { project_id: 'p1' }), chat('b', { project_id: 'p2' }), chat('jenny', { is_primary_jenny: true })];
  const w = mount({ rows, projects: PROJECTS });
  const kept = w.row('a');
  const filter = w.q('#pair [data-action="filter"]');
  assert.ok(filter, 'the button joins the header pair');
  assert.equal(filter.getAttribute('aria-pressed'), null);
  w.tap('[data-action="filter"]');
  assert.equal(w.q('[data-role="sheet"] h2').textContent, 'Show');
  assert.deepEqual(textsOf(w.all('.rp-card .rp-opt')), ['All projects', 'General', 'Tax notes', 'Garden']);
  assert.equal(w.q('[data-filter-project="all"]').getAttribute('aria-pressed'), 'true');
  w.tap('[data-filter-project="p1"]');
  assert.equal(w.q('[data-role="sheet"]'), null);
  assert.equal(w.row('a'), kept);
  assert.equal(w.row('b'), null);
  assert.equal(w.row('jenny'), null, 'her chat is in General');
  assert.equal(filter.getAttribute('aria-pressed'), 'true');
  assert.match(w.q('[data-role="only-project"]').textContent, /Tax notes/);
  w.state.set({ sessions: refreshed(rows), bootstrap: { projects: PROJECTS } });
  assert.equal(w.q('#pair [data-action="filter"]'), filter, 'a refresh keeps the button');
  w.pick('project_general');
  assert.ok(w.row('jenny'));
  assert.equal(w.row('a'), null);
  w.tap('[data-action="show-all"]');
  assert.equal(w.doc.activeElement, w.q('[data-action="filter"]'), 'the focus is on the button that brings the choice back');
  assert.ok(w.row('a') && w.row('b') && w.row('jenny'));
  assert.equal(filter.getAttribute('aria-pressed'), null);
  assert.equal(w.q('[data-role="only-project"]'), null);
});

test('with no named project there is no Show button, and it goes with the view', () => {
  const w = mount({ rows: [chat('a')], projects: [{ project_id: 'project_general', name: 'General' }] });
  assert.equal(w.q('[data-action="filter"]'), null);
  w.state.set({ bootstrap: { projects: PROJECTS } });
  assert.ok(w.q('#pair [data-action="filter"]'));
  w.view.unmount();
  assert.equal(w.q('[data-action="filter"]'), null);
});

test('Load earlier chats stays put and busy while it loads, and the older rows arrive below', async () => {
  let answer;
  const rows = [chat('a')];
  const w = mount({ rows, cursor: 'c2', command: () => new Promise((resolve) => { answer = resolve; }) });
  const more = w.q('[data-action="load-more-chats"]');
  const first = w.row('a');
  more.click();
  assert.equal(w.q('[data-action="load-more-chats"]'), more);
  assert.equal(more.disabled, true);
  assert.equal(more.getAttribute('aria-busy'), 'true');
  assert.equal(more.textContent, 'Loading…');
  answer({ sessions: [chat('old', { updated_at: '2026-12-01T10:00:00Z' })], next_cursor: 'c3' });
  await settle();
  assert.equal(w.q('[data-action="load-more-chats"]'), more);
  assert.equal(more.disabled, false);
  assert.equal(more.getAttribute('aria-busy'), null);
  assert.equal(more.textContent, 'Load earlier chats');
  assert.equal(w.row('a'), first);
  assert.deepEqual(w.all('[data-session-id]').map((node) => node.getAttribute('data-session-id')), ['a', 'old']);
});

// Motion on: every animation waits, so a row that is closing is still in the document.
function moving(options) {
  const runs = [];
  const w = mount(options);
  w.dom.window.Element.prototype.animate = function play(frames, timing) {
    const run = { node: this, frames, timing, cancel() {} };
    runs.push(run);
    return run;
  };
  return { ...w, runs };
}

test('a filter pick fades the new set in and animates no row', () => {
  const rows = [chat('a', { project_id: 'p1' }), chat('b', { project_id: 'p2' })];
  const w = moving({ rows, projects: PROJECTS });
  w.pick('p1');
  assert.equal(w.row('b'), null, 'the other rows go at once');
  const inList = w.runs.filter((run) => w.host.contains(run.node) && run.node.closest('[data-role="chat-list"]'));
  assert.ok(inList.length > 0);
  for (const run of inList) {
    assert.deepEqual(run.frames.map((frame) => Object.keys(frame).join()), ['opacity', 'opacity']);
    assert.notEqual(run.node.tagName, 'LI');
  }
});

// ---- a project's older chats ----

test('choosing a project whose chats are not loaded asks the PC, and says none only after an empty answer', async () => {
  const calls = [];
  const w = mount({
    rows: [chat('a')],
    projects: PROJECTS,
    command: async (operation, params) => {
      calls.push([operation, params]);
      return { sessions: params.project_id === 'p1' ? [chat('older', { project_id: 'p1' })] : [], next_cursor: null };
    },
  });
  w.pick('p1');
  assert.equal(w.q('.rp-empty'), null, 'not said before the PC answered');
  await settle();
  assert.deepEqual(calls[0], ['sessions.list', { project_id: 'p1', limit: 50 }]);
  assert.ok(w.row('older'));
  w.pick('p2');
  assert.equal(w.q('.rp-empty'), null);
  await settle();
  assert.equal(w.q('.rp-empty').textContent, 'No chats in this project yet.');
});

test('a project pages on its own, keeps its rows through a refresh, and a failure offers Try again', async () => {
  const calls = [];
  let down = false;
  const w = mount({
    rows: [chat('a')],
    projects: PROJECTS,
    command: async (operation, params) => {
      calls.push(params);
      if (down) throw Object.assign(new Error('down'), { reason: 'network' });
      return params.cursor
        ? { sessions: [chat('oldest', { project_id: 'p1' })], next_cursor: null }
        : { sessions: [chat('older', { project_id: 'p1' })], next_cursor: 'older' };
    },
  });
  w.pick('p1');
  await settle();
  down = true;
  w.q('[data-action="load-more-chats"]').click();
  await settle();
  assert.equal(w.q('[data-role="project-problem"]').textContent, 'Could not reach your PC.');
  assert.ok(w.row('older'), 'what is there stays');
  down = false;
  w.q('[data-action="retry-project"]').click();
  await settle();
  assert.deepEqual(calls.at(-1), { project_id: 'p1', limit: 50, cursor: 'older' });
  assert.equal(w.q('[data-role="project-problem"]'), null);
  assert.ok(w.row('oldest'));
  assert.equal(w.q('[data-action="load-more-chats"]'), null);
  // A refresh of the newest page drops the older rows from the shared list; the project still shows them.
  w.state.set({ sessions: [chat('a')] });
  assert.ok(w.row('older') && w.row('oldest'));
  w.view.onEvent({ type: 'session_gone', session_id: 'oldest' });
  w.state.set({ sessions: [chat('a')] });
  assert.equal(w.row('oldest'), null);
});

test('each project\'s failure has its own words and its own Try again', async () => {
  const calls = [];
  const w = mount({
    rows: [chat('a', { project_id: 'p1' }), chat('b', { project_id: 'p2' })],
    projects: PROJECTS,
    command: async (operation, params) => {
      calls.push(params.project_id);
      throw Object.assign(new Error('x'), { reason: params.project_id === 'p1' ? 'network' : 'rate_limited' });
    },
  });
  w.pick('p1');
  await settle();
  w.pick('p2');
  await settle();
  assert.equal(w.q('[data-role="project-problem"]').textContent, 'Too many requests. Wait a moment and try again.');
  w.q('[data-action="retry-project"]').click();
  await settle();
  assert.deepEqual(calls, ['p1', 'p2', 'p2']);
});

test('an answer for a project that is no longer chosen is kept and does not change what is shown', async () => {
  let answer;
  const w = mount({ rows: [chat('a', { project_id: 'p2' })], projects: PROJECTS, command: (operation, params) => (params.project_id === 'p1' ? new Promise((resolve) => { answer = resolve; }) : { sessions: [] }) });
  w.pick('p1');
  assert.ok(w.q('.rp-skel'), 'loading rows while none are loaded');
  w.pick('p2');
  answer({ sessions: [chat('older', { project_id: 'p1' })], next_cursor: null });
  await settle();
  assert.equal(w.row('older'), null);
  assert.ok(w.row('a'));
  w.pick('p1');
  assert.ok(w.row('older'));
});

test('choosing a project and going back to All loses and repeats no chat, through refreshes and pages', async () => {
  const dom = new JSDOM('<!doctype html><html><body><main id="app"></main></body></html>');
  const all = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => chat(id, { project_id: id === 'e' ? 'p1' : 'project_general' }));
  const page = (rows, cursor) => {
    const from = cursor ? rows.findIndex((row) => row.session_id === cursor) + 1 : 0;
    const sessions = rows.slice(from, from + 2);
    return { sessions: refreshed(sessions), next_cursor: from + 2 < rows.length ? sessions.at(-1).session_id : null };
  };
  const transport = {
    async session() { return { transport: 'loopback_https' }; },
    onSignedOut() {},
    openEvents() { return { close() {}, wake() {} }; },
    async command(operation, params) {
      if (operation === 'remote.bootstrap') return { projects: PROJECTS };
      if (operation === 'inbox.list') return { items: [] };
      return page(params.project_id ? all.filter((row) => row.project_id === params.project_id) : all, params.cursor);
    },
  };
  const app = createApp({
    document: dom.window.document, location: { hash: '', hostname: 'pc' }, history: {}, transport, storage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  await app.start();
  await settle();
  const q = (selector) => dom.window.document.querySelector(selector);
  const shown = () => [...dom.window.document.querySelectorAll('[data-session-id]')].map((node) => node.getAttribute('data-session-id')).sort();
  const pick = (id) => {
    for (const selector of ['[data-action="filter"]', `[data-filter-project="${id}"]`]) {
      assert.ok(q(selector), `missing ${selector}`);
      q(selector).click();
    }
  };
  pick('p1');
  await settle();
  assert.deepEqual(shown(), ['e']);
  pick('all');
  assert.deepEqual(shown(), ['a', 'b', 'e']);
  await app.refresh(['sessions']);
  assert.equal(app.state.get().sessionsNextCursor, 'b', 'the next page still starts from the unfiltered list');
  for (let i = 0; i < 4 && q('[data-action="load-more-chats"]'); i += 1) {
    q('[data-action="load-more-chats"]').click();
    await settle();
  }
  assert.deepEqual(shown(), ['a', 'b', 'c', 'd', 'e', 'f']);
  await app.refresh(['sessions']);
  assert.deepEqual(shown(), ['a', 'b', 'c', 'd', 'e', 'f']);
});

// ---- New chat ----

test('New chat starts at once with only General, and says when it did not', async () => {
  const calls = [];
  let down = true;
  const w = mount({
    command: async (operation, params) => {
      calls.push([operation, params]);
      if (down) throw new Error('down');
      return { session: chat('new') };
    },
  });
  assert.ok(w.q('.rp-stage > .rp-body.rp-body--float'));
  w.tap('.rp-stage > .rp-float [data-action="new-chat"]');
  await settle();
  assert.equal(w.q('[data-role="sheet"]'), null);
  assert.equal(w.q('[data-role="toast"]').textContent, 'Could not start a chat. Try again.');
  down = false;
  w.tap('[data-action="new-chat"]');
  w.tap('[data-action="new-chat"]');
  await settle();
  assert.deepEqual(calls.slice(1), [['sessions.create', { project_id: 'project_general' }]], 'two taps start one chat');
  assert.deepEqual(w.opened, [['chat', { session_id: 'new' }]]);
});

test('New chat is busy while the PC makes it, and does not open over what was opened meanwhile', async () => {
  let answer;
  const w = mount({ command: (operation) => (operation === 'sessions.create' ? new Promise((resolve) => { answer = resolve; }) : {}) });
  w.tap('[data-action="new-chat"]');
  assert.equal(w.q('[data-action="new-chat"]').getAttribute('aria-busy'), 'true');
  w.place = 'another chat';
  answer({ session: chat('new') });
  await settle();
  assert.ok(w.row('new'), 'it is in the list');
  assert.deepEqual(w.opened, []);
  assert.equal(w.q('[data-action="new-chat"]').hasAttribute('aria-busy'), false);
});

test('New chat with several projects asks where to work', async () => {
  const w = mount({ projects: PROJECTS, command: async () => { throw new Error('down'); } });
  w.tap('[data-action="new-chat"]');
  assert.equal(w.q('[data-role="sheet"] h2').textContent, 'Work in');
  assert.deepEqual(w.all('.rp-card .rp-opt[data-project-id]').map((node) => node.getAttribute('data-project-id')), ['project_general', 'p1', 'p2']);
  w.tap('[data-project-id="p2"]');
  await settle();
  assert.equal(w.q('[data-role="sheet"] [data-role="notice"]').textContent, 'Could not start a chat. Try again.');
});
