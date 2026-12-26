'use strict';
// new-test-file: the helper navigator (row 257 2D) is a new surface; the monitor controller and rail test files are at their line caps.

/* The navigator beside an open helper detail: wide at 720 CSS px of the detail host (a ResizeObserver, never the window), an overlay
 * below, one-action switching with each attempt's tab, reading position and draft kept, and the keyboard. Driven through the real pane
 * controller in jsdom with the helpers' own sessions as the data (the rail is the reduced pull contract the controller test uses). */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createSubagentMonitorController } = require('../renderer/chat/renderer-subagent-monitor-controller');
const sessionDetail = require('../renderer/chat/renderer-subagent-session-detail');
const controls = require('../renderer/chat/renderer-subagent-controls');
const helpersList = require('../renderer/chat/renderer-subagent-helpers-list');
const helperNav = require('../renderer/chat/renderer-subagent-helper-nav');

const flush = async (n = 12) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const PAGE = '<!doctype html><body><section id="chatView"><div id="chatThreadStage"><div class="chat-thread-shell">'
  + '<button id="origin" data-subagent-open="call-1">Open</button></div><aside id="subagentInspector" hidden aria-hidden="true"></aside></div></section>'
  + '<div id="ideChatDock"></div><aside id="artifactReviewPanel"></aside></body>';

function helper(id, extra = {}) {
  return {
    helperSessionId: `hs-${id}`, workId: `work-${id}`, title: `Helper ${id.toUpperCase()}`, state: 'running', background: true, model: 'glimmer', provider: 'local', effort: 'low',
    startedAt: 1_000 + id.charCodeAt(0), endedAt: null, lastStep: null, terminalReason: '', toolCallId: `call-${id}`, ordinal: 1, prompt: { text: 'Read a.js.', truncated: false },
    steps: [{ tool_name: 'read_file', summary: 'a.js', status: 'completed' }], stepCount: 1, answer: null, answerTruncated: false, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, ...extra,
  };
}

// The panel's side of the pull contract, with the clicks and keys the real rail forwards.
function fakeRail(doc) {
  const panel = doc.getElementById('artifactReviewPanel');
  const rail = {
    PANEL_ID: 'artifactReviewPanel', handle: null, page: '', helpersBack: 0,
    open(request) { rail.handle = request.handle; rail.page = request.page; rail.repaint(); return true; },
    setPage(page) { rail.page = page; },
    repaint() {
      const parts = rail.handle?.panelMarkup?.();
      if (!parts) return;
      const html = `<div class="subagent-monitor-shell" data-subagent-page="${rail.page}">${parts.header}${parts.body}${parts.footer}</div>`;
      if (panel.querySelector(':scope > .subagent-monitor-shell')) rail.handle.preserveLiveState(panel, () => rail.handle.updateMarkup(panel, html)); // as the rail does: patched in place
      else panel.innerHTML = html;
    },
    close() { rail.handle = null; panel.innerHTML = ''; },
    backToHelpers() { rail.helpersBack += 1; rail.handle?.released?.('back'); rail.handle = null; panel.innerHTML = '<div data-subagent-list-announce></div>'; },
  };
  panel.addEventListener('click', (event) => rail.handle?.handleClick?.(event));
  panel.addEventListener('keydown', (event) => rail.handle?.handleKeydown?.(event), true);
  return rail;
}

function fakeObserver(win) {
  const all = [];
  win.ResizeObserver = class { constructor(cb) { this.cb = cb; this.targets = []; this.disconnected = false; all.push(this); } observe(el) { this.targets.push(el); } unobserve() {} disconnect() { this.disconnected = true; } };
  const live = () => all.filter((entry) => !entry.disconnected);
  return { all, live, resize(width) { for (const entry of live()) entry.cb([{ target: entry.targets[0], contentRect: { width } }]); } };
}

function fakeClock(win) {
  let next = 1;
  const pending = new Map();
  win.setTimeout = (fn, ms) => { const id = next++; pending.set(id, { fn, ms }); return id; };
  win.clearTimeout = (id) => { pending.delete(id); };
  return { run(ms) { const hit = [...pending.entries()].find(([, entry]) => entry.ms === ms); if (!hit) return false; pending.delete(hit[0]); hit[1].fn(); return true; } };
}

// helpers: an array of helper sessions the chat has; open: 'A' opens that one on its own session (the Helpers list's route).
async function setup(t, { ids = ['a', 'b', 'c'], extra = {}, messages = [], open = 'a', origin = 'helpers', width = 720, idSuffix = '', lazy = false } = {}) {
  const dom = new JSDOM(PAGE, { pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const win = dom.window;
  const doc = win.document;
  const sessions = new Map(ids.map((id) => [id, helper(id, extra[id])]));
  const calls = { message: [], detail: [], stop: [] };
  const logs = [];
  const gates = new Map();
  const listeners = new Set();
  win.jennyShell = { subagentControl: {
    listHelpers: async () => ({ ok: true, helpers: [...sessions.values()] }),
    getHelperDetail: async (request) => {
      calls.detail.push(request.helperSessionId);
      const gate = gates.get(request.helperSessionId);
      if (gate) await gate.promise;
      const found = [...sessions.values()].find((entry) => entry.helperSessionId === request.helperSessionId);
      return found ? { ok: true, helper: found } : { ok: false, reason: 'not_found' };
    },
    messageHelper: async (request) => { calls.message.push(request); return { ok: true, status: 'queued', actionId: request.actionId }; },
    stopBackground: async (request) => { calls.stop.push(request); return { ok: true, outcomes: [] }; },
    onChanged: (handler) => { listeners.add(handler); return () => listeners.delete(handler); },
  } };
  Object.assign(win, { rendererSubagentSessionDetail: sessionDetail, rendererSubagentControls: controls, rendererSubagentHelpersList: helpersList, rendererSubagentHelperNav: helperNav });
  // lazy: the action-routing modules arrive late, through a loader that answers only when the test lets it (as the app's script loader does)
  const loads = [];
  if (lazy) {
    const modules = { 'renderer/chat/renderer-subagent-monitor-host.js': ['rendererSubagentMonitorHost', () => require('../renderer/chat/renderer-subagent-monitor-host')],
      'renderer/chat/renderer-subagent-monitor-tabs.js': ['rendererSubagentMonitorTabs', () => require('../renderer/chat/renderer-subagent-monitor-tabs')],
      'renderer/chat/renderer-subagent-open-chat.js': ['rendererSubagentOpenChat', () => require('../renderer/chat/renderer-subagent-open-chat')] };
    win.scriptLoaderUtils = { ensureScript: ({ src, isReady }) => new Promise((resolve) => loads.push(() => { const hit = modules[src]; if (hit) win[hit[0]] = hit[1](); resolve(isReady()); })) };
  }
  const observer = fakeObserver(win);
  const clock = fakeClock(win);
  const rail = fakeRail(doc);
  const state = { currentSessionId: 'session-1' };
  const controller = createSubagentMonitorController({ state, windowRef: win, documentRef: doc, inspector: doc.getElementById('subagentInspector'), idSuffix, rail, getMessages: () => messages, appendClientLog: (level, event) => logs.push(`${level} ${event}`) });
  controller.bind();
  t.after(() => { controller.dispose(); controls.dispose(); });
  const panel = doc.getElementById('artifactReviewPanel');
  const rig = {
    win, doc, panel, rail, controller, observer, clock, sessions, calls, state, logs,
    async loadScripts() { loads.splice(0).forEach((done) => done()); await flush(); },
    gate(id) { let release; const promise = new Promise((resolve) => { release = resolve; }); gates.set(`hs-${id}`, { promise }); return release; },
    emit: (event) => listeners.forEach((fn) => fn(event)),
    row: (id) => panel.querySelector(`[data-subagent-nav-row="session:hs-${id}"]`),
    toggle: () => panel.querySelector('[data-subagent-nav-toggle]'),
    nav: () => panel.querySelector('nav[data-subagent-nav]'),
    split: () => panel.querySelector('.subagent-monitor-split'),
    title: () => panel.querySelector('.subagent-detail-title')?.textContent,
    field: () => panel.querySelector('textarea[data-subagent-message]'),
    body: () => panel.querySelector('.subagent-monitor-body'),
    type(text) { const field = rig.field(); field.value = text; field.dispatchEvent(new win.Event('input', { bubbles: true })); },
    key(target, key) { const event = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }); target.dispatchEvent(event); return event; },
    async settle() { await flush(); },
  };
  if (open) {
    assert.equal(await controller.openHelperSession(`hs-${open}`, { origin }), true, 'precondition: the helper opens on its drill-in');
    await flush();
    if (width) observer.resize(width);
  }
  return rig;
}

test('719 CSS px of the detail host is one reading column with a toggle; 720 shows the navigator beside the detail', async (t) => {
  const rig = await setup(t, { width: 719 });
  assert.equal(rig.split().getAttribute('data-subagent-nav-mode'), 'narrow');
  assert.equal(rig.nav(), null, 'narrow: no column until the toggle opens it');
  assert.equal(rig.toggle().getAttribute('aria-expanded'), 'false');
  assert.equal(rig.toggle().getAttribute('aria-label'), 'Show helper list (3)', 'the toggle says what it does and how many helpers');
  rig.observer.resize(720);
  assert.equal(rig.split().getAttribute('data-subagent-nav-mode'), 'wide');
  assert.ok(rig.nav(), 'wide: the column shows by default');
  assert.equal(rig.toggle().getAttribute('aria-expanded'), 'true');
  assert.equal(rig.toggle().getAttribute('aria-label'), 'Hide helper list (3)');
  assert.equal(rig.toggle().getAttribute('aria-controls'), rig.nav().id);
  assert.equal(rig.panel.querySelector('.subagent-monitor-main').hasAttribute('inert'), false, 'wide: nothing is covered');
  assert.equal(rig.observer.live().length, 1, 'one observer, on the detail host');
  assert.equal(rig.observer.live()[0].targets[0], rig.panel, 'the host the detail paints into, not the window');
});

test('one helper opens straight to its detail with no navigator and no toggle', async (t) => {
  const rig = await setup(t, { ids: ['a'] });
  assert.equal(rig.title(), 'Helper A');
  assert.equal(rig.toggle(), null);
  assert.equal(rig.split(), null);
  assert.equal(rig.observer.live().length, 0, 'nothing is observed while there is nothing to show');
});

test('groups come from the list projection: Needs you, Working, Finished with hairline classes; only exceptional state is worded', async (t) => {
  const rig = await setup(t, { ids: ['a', 'b', 'c', 'd'], extra: { b: { state: 'needs_attention' }, c: { state: 'completed', endedAt: 5_000, background: false }, d: { state: 'failed', endedAt: 6_000, terminalReason: 'budget_exhausted' } } });
  const groups = [...rig.nav().querySelectorAll('[data-subagent-nav-group]')];
  assert.deepEqual(groups.map((group) => group.getAttribute('data-subagent-nav-group')), ['needs', 'working', 'finished']);
  assert.deepEqual(groups.map((group) => group.classList.contains('subagent-nav-group--rule')), [false, true, true], 'a hairline between groups, none before the first');
  assert.deepEqual(groups.map((group) => group.getAttribute('aria-label')), ['Needs you', 'Working', 'Finished']);
  assert.equal(rig.row('b').querySelector('.subagent-nav-state').textContent, 'Needs you');
  assert.equal(rig.row('a').querySelector('.subagent-nav-state'), null, 'a plain Running is the glyph and the group');
  assert.equal(rig.row('c').querySelector('.subagent-nav-state'), null, 'a plain Completed too');
  assert.match(rig.row('d').querySelector('.subagent-nav-state').textContent, /\S/, 'a limit or failure is worded beside the name');
  assert.match(rig.row('d').getAttribute('title'), /Helper D · /, 'the full title and status show on hover and focus');
  assert.equal(rig.row('d').getAttribute('aria-label').startsWith('Helper D, '), true, 'and in the accessible name');
  assert.equal(rig.nav().getAttribute('aria-label'), 'Helpers in this chat');
});

test('the open helper is the one aria-current row; model text in a title stays text', async (t) => {
  const rig = await setup(t, { extra: { b: { title: '<img src=x onerror=alert(1)>' }, c: { title: '<img src=x onerror=alert(1)>' } } });
  const current = [...rig.nav().querySelectorAll('[aria-current="true"]')];
  assert.deepEqual(current.map((el) => el.getAttribute('data-subagent-nav-row')), ['session:hs-a']);
  assert.equal(rig.nav().querySelector('img'), null, 'a title is escaped');
  assert.equal(rig.row('b').querySelector('.subagent-nav-name').textContent, '<img src=x onerror=alert(1)>');
  assert.notEqual(rig.row('b'), rig.row('c'), 'same-name peers are rows of their own, keyed by identity');
  assert.equal(rig.row('b').getAttribute('aria-label').startsWith('<img src=x'), true);
});

test('selecting B and returning to A restores each attempt\'s draft, tab and reading position; focus stays on the activated row', async (t) => {
  const rig = await setup(t);
  Object.defineProperty(rig.win.Element.prototype, 'scrollHeight', { configurable: true, get: () => 1000 });
  Object.defineProperty(rig.win.Element.prototype, 'clientHeight', { configurable: true, get: () => 300 });
  rig.type('for A');
  rig.doc.querySelector('[data-subagent-view]').dispatchEvent(new rig.win.CustomEvent('inv-segmented-change', { bubbles: true, detail: { value: 'transcript' } }));
  const tab = () => rig.panel.querySelector('[data-subagent-view] [aria-checked="true"]')?.getAttribute('data-value');
  assert.equal(tab(), 'transcript');
  rig.body().scrollTop = 120;

  rig.row('b').click();
  await rig.settle();
  assert.equal(rig.title(), 'Helper B');
  assert.equal(rig.field().value, '', 'A\'s text is not B\'s draft');
  assert.equal(rig.field().getAttribute('data-subagent-message'), 'work-b');
  assert.equal(tab(), 'transcript', 'a first visit keeps the tab the owner was on');
  assert.equal(rig.body().scrollTop, 1000, 'a first visit to a running transcript starts at its newest step');
  assert.equal(rig.doc.activeElement, rig.row('b'), 'wide: focus stays on the activated row');
  assert.deepEqual([...rig.nav().querySelectorAll('[aria-current="true"]')].map((el) => el.getAttribute('data-subagent-nav-row')), ['session:hs-b']);
  rig.type('for B');
  rig.body().scrollTop = 900; // at the bottom: it follows the latest

  rig.row('a').click();
  await rig.settle();
  assert.equal(rig.title(), 'Helper A');
  assert.equal(rig.field().value, 'for A', 'the draft comes back');
  assert.equal(tab(), 'transcript');
  assert.equal(rig.body().scrollTop, 120, 'and the reading position');
  assert.equal(controls.getDraft('work-b'), 'for B', 'B keeps its own');
  rig.row('b').click();
  await rig.settle();
  assert.equal(rig.field().value, 'for B');
  assert.equal(rig.body().scrollTop, 1000, 'an attempt left at the bottom follows the latest on return');
  assert.deepEqual(rig.calls.message, [], 'navigation alone sent nothing');
});

test('Up, Down, Home and End move focus through the rows; Enter and Space select; Back keys do nothing in the navigator', async (t) => {
  const rig = await setup(t);
  const rows = () => [...rig.nav().querySelectorAll('[data-subagent-nav-row]')];
  assert.deepEqual(rows().map((el) => el.getAttribute('data-subagent-nav-row')), ['session:hs-c', 'session:hs-b', 'session:hs-a'], 'the projection\'s order: newest launch first');
  assert.deepEqual(rows().map((el) => el.getAttribute('tabindex')), ['-1', '-1', '0'], 'Tab reaches one stop: the open helper');
  rig.row('a').focus();
  assert.equal(rig.key(rig.row('a'), 'ArrowUp').defaultPrevented, true);
  assert.equal(rig.doc.activeElement, rig.row('b'));
  rig.key(rig.row('b'), 'Home');
  assert.equal(rig.doc.activeElement, rig.row('c'));
  rig.key(rig.row('c'), 'ArrowUp');
  assert.equal(rig.doc.activeElement, rig.row('c'), 'it stops at the start');
  rig.key(rig.row('c'), 'End');
  assert.equal(rig.doc.activeElement, rig.row('a'));
  rig.key(rig.row('a'), 'ArrowDown');
  assert.equal(rig.doc.activeElement, rig.row('a'), 'and at the end');
  assert.equal(rig.title(), 'Helper A', 'moving focus selects nothing');
  rig.key(rig.row('a'), 'ArrowLeft');
  rig.key(rig.row('a'), 'Backspace');
  assert.equal(rig.panel.querySelector('.subagent-monitor-shell').getAttribute('data-subagent-page'), 'detail', 'ArrowLeft and Backspace are not "back" here');
  rig.key(rig.row('c'), 'Enter');
  await rig.settle();
  assert.equal(rig.title(), 'Helper C');
  assert.equal(rig.doc.activeElement, rig.row('c'));
  rig.key(rig.row('b'), ' ');
  await rig.settle();
  assert.equal(rig.title(), 'Helper B');
});

test('narrow: the toggle opens an overlay over an inert detail; selection, the scrim and Escape each dismiss it and focus returns to the toggle', async (t) => {
  const rig = await setup(t, { width: 500 });
  let reached = 0;
  rig.doc.addEventListener('click', () => { reached += 1; });
  rig.toggle().click();
  assert.equal(rig.split().getAttribute('data-subagent-nav-open'), 'true');
  assert.equal(rig.panel.querySelector('.subagent-monitor-main').hasAttribute('inert'), true, 'the covered detail is inert');
  assert.equal(rig.toggle().getAttribute('aria-expanded'), 'true');
  assert.equal(rig.doc.activeElement, rig.row('a'), 'focus moves into the list, on the open helper');
  assert.equal(rig.key(rig.row('a'), 'Escape').defaultPrevented, true);
  assert.equal(rig.nav(), null, 'Escape closes the overlay');
  assert.equal(rig.doc.activeElement, rig.toggle());
  assert.equal(rig.panel.querySelector('.subagent-monitor-main').hasAttribute('inert'), false);

  rig.toggle().click();
  rig.row('b').click();
  await rig.settle();
  assert.equal(rig.title(), 'Helper B', 'selection switches and dismisses');
  assert.equal(rig.nav(), null);
  assert.equal(rig.doc.activeElement, rig.toggle());

  rig.toggle().click();
  reached = 0;
  rig.panel.querySelector('[data-subagent-nav-scrim]').click();
  assert.equal(rig.nav(), null, 'an outside click dismisses');
  assert.equal(reached, 0, 'and is not passed through');
  assert.equal(rig.title(), 'Helper B', 'it selected nothing');
  assert.equal(rig.doc.activeElement, rig.toggle());
});

test('a resize closes the overlay and brings back the wide choice kept for this chat', async (t) => {
  const rig = await setup(t);
  rig.toggle().click(); // wide: hide the column
  assert.equal(rig.nav(), null);
  assert.equal(rig.toggle().getAttribute('aria-label'), 'Show helper list (3)');
  rig.observer.resize(400);
  rig.toggle().click();
  assert.ok(rig.nav(), 'the overlay is open');
  rig.observer.resize(900);
  assert.equal(rig.split().getAttribute('data-subagent-nav-open'), 'false', 'a resize closes the overlay');
  assert.equal(rig.nav(), null, 'wide again: still hidden, as the owner left it');
  rig.toggle().click();
  assert.ok(rig.nav(), 'and shown again by the toggle');
});

test('rapid A to B to C: the newest choice wins and a late answer for the helper left behind is ignored', async (t) => {
  const rig = await setup(t);
  const releaseB = rig.gate('b');
  const releaseC = rig.gate('c');
  rig.row('b').click();
  await rig.settle();
  rig.row('c').click();
  await rig.settle();
  releaseC();
  await rig.settle();
  assert.equal(rig.title(), 'Helper C');
  releaseB();
  await rig.settle();
  assert.equal(rig.title(), 'Helper C', 'B answered late and did not take the panel back');
  assert.deepEqual([...rig.nav().querySelectorAll('[aria-current="true"]')].map((el) => el.getAttribute('data-subagent-nav-row')), ['session:hs-c']);
});

test('Finished shows the six newest and the open older helper too, with the folded count', async (t) => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
  const extra = Object.fromEntries(ids.map((id, i) => [id, { state: 'completed', endedAt: 10_000 + i, background: false }]));
  const rig = await setup(t, { ids, extra, open: 'a' });
  const shown = () => [...rig.nav().querySelectorAll('[data-subagent-nav-group="finished"] [data-subagent-nav-row]')].length;
  assert.equal(shown(), 7, 'six newest plus the older open row');
  assert.equal(rig.nav().querySelector('[data-subagent-nav-more]').textContent, 'Show 2 more helpers', 'the open row is not in the hidden count');
  rig.nav().querySelector('[data-subagent-nav-more]').click();
  assert.equal(shown(), 9);
  assert.equal(rig.nav().querySelector('[data-subagent-nav-more]').textContent, 'Show fewer');
});

test('a text-only tick keeps the navigator and the composer as they are', async (t) => {
  const rig = await setup(t);
  rig.type('keep me');
  const [navEl, field, navHtml] = [rig.nav(), rig.field(), rig.nav().outerHTML];
  rig.sessions.get('a').steps.push({ tool_name: 'grep', summary: 'x', status: 'completed' });
  rig.sessions.get('a').stepCount = 2;
  rig.emit({ kind: 'helper_step', sessionId: 'session-1' });
  assert.equal(rig.clock.run(200), true);
  await rig.settle();
  assert.equal(rig.nav(), navEl, 'the same navigator node');
  assert.equal(rig.nav().outerHTML, navHtml);
  assert.equal(rig.field(), field, 'the composer is not remounted');
  assert.equal(rig.field().value, 'keep me');
});

test('observers are released when the monitor closes, the pane hides, and when it is disposed', async (t) => {
  const rig = await setup(t);
  assert.equal(rig.observer.live().length, 1);
  Object.defineProperty(rig.doc, 'hidden', { configurable: true, get: () => true });
  rig.doc.dispatchEvent(new rig.win.Event('visibilitychange'));
  assert.equal(rig.observer.live().length, 0, 'hidden: released');
  Object.defineProperty(rig.doc, 'hidden', { configurable: true, get: () => false });
  rig.doc.dispatchEvent(new rig.win.Event('visibilitychange'));
  assert.equal(rig.observer.live().length, 1, 'shown again: watching again');
  rig.controller.close();
  assert.equal(rig.observer.live().length, 0, 'closed: released');
  assert.equal(rig.nav(), null);
});

test('each pane keeps its own navigator: its landmark id, its observer, and its hidden-column choice', async (t) => {
  const first = await setup(t, { idSuffix: '-pane1' });
  const second = await setup(t, { idSuffix: '-pane2' });
  assert.equal(first.nav().id, 'subagentHelperNav-pane1');
  assert.equal(second.nav().id, 'subagentHelperNav-pane2');
  first.toggle().click(); // pane 1 hides its column
  assert.equal(first.nav(), null);
  assert.ok(second.nav(), 'pane 2 is untouched');
  assert.equal(first.observer.live().length, 1);
  assert.equal(second.observer.live().length, 1, 'one observer each, on its own host');
});

test('an action clicked before the routing module has loaded is held and runs once after it loads', async (t) => {
  const rig = await setup(t, { lazy: true });
  const stop = rig.panel.querySelector('[data-subagent-stop]');
  assert.ok(stop, 'precondition: a running helper offers Stop');
  const first = new rig.win.MouseEvent('click', { bubbles: true, cancelable: true });
  stop.dispatchEvent(first);
  stop.click(); // a second press while it is held does not queue a second stop
  await rig.settle();
  assert.equal(first.defaultPrevented, true);
  assert.deepEqual(rig.calls.stop, [], 'nothing runs before the module is there');
  await rig.loadScripts();
  assert.equal(rig.calls.stop.length, 1, 'then the held Stop reaches the helper exactly once');
  assert.deepEqual(rig.calls.stop[0].helperSessionIds, ['hs-a']);
  assert.deepEqual(rig.logs.filter((line) => line.includes('click_dropped')), []);
});

test('a held click whose control was repainted away is dropped and logged, not replayed', async (t) => {
  const rig = await setup(t, { lazy: true });
  rig.panel.querySelector('[data-subagent-stop]').click();
  rig.panel.querySelector('[data-subagent-stop]').remove(); // the pane repainted before the module arrived
  await rig.loadScripts();
  assert.deepEqual(rig.calls.stop, []);
  assert.ok(rig.logs.includes('INFO subagent_monitor.click_dropped'));
});

test('row 257 3D: an earlier attempt that is open still belongs to its helper\'s row, so the navigator does not drop it', () => {
  const row = { helperSessionId: 'hs-3', delegationKey: '', childKey: '', attempts: [], earlier: [{ helperSessionId: 'hs-2' }, { helperSessionId: 'hs-1' }] };
  assert.equal(helperNav.matches(row, { helperSessionId: 'hs-3' }), true, 'the newest attempt');
  assert.equal(helperNav.matches(row, { helperSessionId: 'hs-1' }), true, 'an earlier attempt');
  assert.equal(helperNav.matches(row, { helperSessionId: 'hs-9' }), false, 'another helper');
  assert.equal(helperNav.matches({ ...row, earlier: undefined }, { helperSessionId: 'hs-1' }), false, 'a row from before attempts were grouped');
});
