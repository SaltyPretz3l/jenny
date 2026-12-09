'use strict';

/* Row 59 checkpoint 2, slice S3: the session rail's detail routing, untrusted text, focus,
   keyboard, hosted panes, remount and disposal, in jsdom against the shared fixture in
   tests/helpers/session-rail-fixture.js. Data flow, hosting and disclosures live in
   tests/renderer-session-rail.test.js. */

const test = require('node:test');
const assert = require('node:assert/strict');
const rails = require('../renderer/chat/renderer-session-rail.js');
const { hostInDocument, flush, sleep, wrapper, summaryFor, createBridge, createFixture, docked } = require('./helpers/session-rail-fixture.js');

const { mountSessionRail } = rails;

test('rows open details through the C3 API for the pane\u2019s own session, naming that pane', async () => {
  const f = await docked({ sessionId: 'sess_a' });
  const click = (selector) => { const node = f.doc.querySelector(selector); node.click(); return node; };
  // Row 204: Project and Context have their own controls in the rail; no row asks a composer popover to open.
  assert.equal(f.doc.querySelector('[data-rail-surface="environment"], [data-rail-surface="context"]'), null);
  f.doc.querySelector('[data-rail-project]').click();
  assert.deepEqual(f.detail.calls, []);
  const run = click('[data-rail-run]');
  assert.deepEqual(f.detail.calls.at(-1), { surface: 'background_tasks', ownerSessionId: 'sess_a', opener: run, pane: f.pane }, 'an unwired run opens the task detail');
  assert.equal(f.detail.calls.every((call) => call.ownerSessionId === 'sess_a' && call.pane === f.pane), true);
  assert.equal(f.bridge.setViewCalls.every((call) => Object.hasOwn(call.patch, 'disclosures')), true, 'opening details writes no view state');
  f.api.dispose();
});

test('the owner is the pane\u2019s session even after the session changes', async () => {
  const f = await docked({ sessionId: 'sess_a' });
  f.changeSession('sess_b');
  await flush();
  f.doc.querySelector('[data-rail-run]').click();
  assert.equal(f.detail.calls.at(-1).ownerSessionId, 'sess_b');
  f.api.dispose();
});

test('without the detail API a row click is a no-op, not an error', async () => {
  const f = await docked();
  f.window.rendererChatWorkspaceDetail = undefined;
  const bare = createFixture({ bridge: createBridge() });
  await flush();
  const row = bare.doc.querySelector('[data-rail-run]');
  bare.detail.open = undefined;
  assert.doesNotThrow(() => row.click());
  assert.equal(bare.detail.calls.length, 0, 'nothing was opened');
  assert.equal(bare.pane.dataset.sessionRail, 'hosted', 'the rail stays as it was');
  bare.api.dispose();
  f.api.dispose();
});

test('untrusted strings are text, never markup', async () => {
  const bridge = createBridge({
    respond: (request) => ({
      schema_version: 1, ok: true, workspace_view: bridge.view, coordination_revision: 0,
      summary: summaryFor(request.session_id, {
        environment: wrapper({ project_name: '<img src=x onerror="window.__pwn=1">', display_path: 'C:\\<b>bold</b>', branch: '"><script>window.__pwn=2</script>', worktree_id: null, execution_environment: 'local', run_mode: 'auto' }),
        outputs: wrapper({ items: [{ artifact_id: 'art"x', display_name: '<img src=x onerror=1>', kind: 'script', availability: 'available' }], total_count: 1, next_cursor: null }),
      }),
    }),
  });
  const runs = [{ id: 'chat:art"onclick="x', kind: 'helper', label: '<svg onload=alert(1)>', startedAt: 1, canStop: false },
    { id: 'chat:kid', kind: 'linked', label: '<img src=x onerror=1>', startedAt: 1, canStop: false, sessionId: 'kid' }];
  const steps = [{ text: '<i onclick=alert(2)>step</i>', state: 'now' }];
  const f = await docked({ bridge, mountOptions: { getRunningRows: () => runs, getChecklist: () => steps, stopRun: () => true } });
  const tray = f.doc.querySelector('.session-rail-tray');
  for (const tag of ['img', 'script', 'svg[onload]', 'b', 'i']) assert.equal(tray.querySelector(tag), null, tag);
  assert.equal(f.window.__pwn, undefined);
  assert.match(f.text('this_chat'), /<img src=x onerror="window.__pwn=1">/);
  assert.match(f.text('running_now'), /<svg onload=alert\(1\)>/);
  assert.match(f.text('running_now'), /<img src=x onerror=1>/, 'a linked chat\u2019s label');
  assert.equal(tray.querySelector('[data-rail-run-stop="chat:kid"]').getAttribute('aria-label'), 'Stop <img src=x onerror=1>', 'its Stop names it as text');
  assert.match(f.text('outputs'), /<img src=x onerror=1>Script/);
  assert.equal(tray.querySelector('[data-rail-surface="outputs"]').getAttribute('data-rail-resource'), 'art"x');
  assert.match(f.text('checklist'), /<i onclick=alert\(2\)>step<\/i>/);
  const row = tray.querySelector('[data-rail-run]');
  assert.equal(row.getAttribute('data-rail-run'), 'chat:art"onclick="x', 'the id round-trips as an attribute value');
  assert.equal(row.hasAttribute('onclick'), false);
  f.api.dispose();
});

test('a patch that replaces rows keeps focus on the same row', async () => {
  let runs = [{ id: 'chat:a', kind: 'helper', label: 'first', startedAt: 1, canStop: false }];
  const f = await docked({ mountOptions: { getRunningRows: () => runs } });
  const row = f.doc.querySelector('[data-row-key="run:chat:a"]');
  row.focus();
  assert.equal(f.doc.activeElement, row);
  runs = [...runs, { id: 'chat:b', kind: 'helper', label: 'second', startedAt: 2, canStop: false }];
  rails.syncHosts();
  assert.equal(f.value('running_now'), '2');
  const after = f.doc.querySelector('[data-row-key="run:chat:a"]');
  assert.equal(f.doc.activeElement, after, 'focus survived the row replacement');
  f.api.dispose();
});

test('keyboard: every control is a native button, reachable in DOM order', async () => {
  const f = await docked({ mountOptions: { getRunModeControl: () => ({ setRunMode: () => true }) } });
  const tray = f.doc.querySelector('.session-rail-tray');
  const controls = [...tray.querySelectorAll('button')];
  assert.ok(controls.length >= 7, 'four headers plus the rows');
  // The Run mode segments are one roving tab stop: the pressed segment is reachable, the others by the arrow keys.
  const stops = controls.filter((node) => node.getAttribute('role') !== 'radio');
  assert.ok(stops.every((node) => node.type === 'button' && node.tabIndex === 0));
  assert.deepEqual(controls.filter((node) => node.getAttribute('role') === 'radio').map((node) => node.tabIndex), [-1, 0, -1]);
  assert.ok(controls.every((node) => (node.textContent.trim() || node.getAttribute('aria-label'))), 'every control has an accessible name');
  f.api.dispose();
});

test('no bridge (hosted, browser, or the bridge not built yet): the rail steps aside', async () => {
  const f = await docked({ bridgeMissing: true });
  assert.equal(f.rail().hidden, true);
  assert.equal(f.pane.dataset.sessionRail, 'hidden');
  assert.equal(f.api.getMode(), 'hidden');
  f.api.dispose();
});

test('a pane that becomes the IDE dock body gets no rail, and gets it back when it leaves', async () => {
  const f = await docked();
  f.pane.classList.add('ide-chat-dock-body');
  await flush();
  assert.equal(f.pane.dataset.sessionRail, 'hidden');
  assert.equal(f.rail().hidden, true);
  f.pane.classList.remove('ide-chat-dock-body');
  await flush();
  assert.equal(f.pane.dataset.sessionRail, 'hosted', 'handing the pane back restores the rail');
  f.api.dispose();
});

test('remount replaces the previous rail', async () => {
  const f = await docked();
  const second = mountSessionRail({
    pane: f.pane, chatTimeline: f.doc.getElementById('timeline'),
    getSessionId: () => f.state.sessionId, bridge: f.bridge, detail: f.detail, windowRef: f.window,
  });
  await flush();
  assert.equal(f.doc.querySelectorAll('[data-session-rail-root]').length, 1);
  second.dispose();
  f.api.dispose();
});

test('dispose releases the bridge subscription, observers, listeners, timers and every node', async () => {
  const f = await docked();
  assert.equal(f.bridge.listeners.size, 1);
  f.bridge.emit({ schema_version: 1, session_id: 'sess_a', revision: 2 });
  f.api.dispose();
  f.api.dispose();
  assert.equal(f.bridge.listeners.size, 0, 'unsubscribed');
  assert.equal(f.doc.querySelector('[data-session-rail-root]'), null);
  assert.equal(f.pane.hasAttribute('data-session-rail'), false);
  const calls = f.bridge.summaryCalls.length;
  f.changeSession('sess_b');
  f.window.dispatchEvent(new f.window.CustomEvent('jenny:focused-chat-changed'));
  await sleep(200);
  assert.equal(f.bridge.summaryCalls.length, calls, 'a disposed rail is deaf to the window and to its pending timer');
});

test('the bind abort signal disposes the rail', async () => {
  const f = await docked();
  f.controller.abort();
  assert.equal(f.doc.querySelector('[data-session-rail-root]'), null);
  assert.equal(f.bridge.listeners.size, 0);
});

test('a signal that is already aborted mounts nothing', () => {
  const f = createFixture();
  f.api.dispose();
  const controller = new f.window.AbortController();
  controller.abort();
  const api = mountSessionRail({
    pane: f.pane, getSessionId: () => 'sess_a', bridge: f.bridge, windowRef: f.window, signal: controller.signal,
  });
  assert.equal(api, null);
  assert.equal(f.doc.querySelector('[data-session-rail-root]'), null);
});

test('mount refuses a missing pane or session reader', () => {
  assert.equal(mountSessionRail({}), null);
  assert.equal(mountSessionRail({ pane: {} }), null);
});

test('row 59 cp5a: a linked chat row opens that chat through the configured port', async () => {
  const linkedSummary = (request, bridge) => ({
    schema_version: 1, ok: true, workspace_view: bridge.view, coordination_revision: bridge.revision,
    summary: summaryFor(request.session_id, {
      background_tasks: wrapper({
        scope: 'session_and_direct_children', counts: { active: 1, waiting: 0, failed: 0, completed: 0 }, coverage: 'complete', unsupported_sources: [],
        items: [{ source_kind: 'linked_chat_turn', operation_id: 'op_child', session_id: 'sess_child', title: 'Child chat', state: 'running', started_at: null, finished_at: null, output_ref: null }],
      }),
    }),
  });
  const opened = [];
  rails.configure({ openSession: (id) => opened.push(id) });
  try {
    const f = await docked({ bridge: createBridge({ respond: linkedSummary }) });
    const row = f.doc.querySelector('[data-rail-session="sess_child"]');
    assert.ok(row, 'the linked row carries its child session');
    row.click();
    assert.deepEqual(opened, ['sess_child']);
    assert.equal(f.detail.calls.length, 0, 'the linked row does not open the task detail');
    f.api.dispose();
  } finally {
    rails.configure({ openSession: () => {} });
  }
  const opened2 = [];
  rails.configure({ openSession: (id) => opened2.push(id) });
  const g = await docked({ bridge: createBridge({ respond: linkedSummary }) });
  g.doc.querySelector('[data-rail-session="sess_child"]').click();
  assert.deepEqual(opened2, ['sess_child'], 'a later configure replaces the port');
  g.api.dispose();
});

// Row 190: in the Chat workbench the focused pane's rail lives in the right stack's Session view.
test('hosted: getHost moves the rail into its host; null sends it home hidden; no getHost leaves it hidden', async () => {
  const fixture = createFixture({ sessionId: 'sess_hosted' });
  await flush();
  const host = fixture.doc.createElement('div');
  fixture.doc.body.appendChild(host);
  let target = host;
  try {
    rails.configure({ getHost: () => target });
    rails.syncHosts();
    await flush();
    assert.equal(fixture.api.getMode(), 'hosted');
    assert.equal(fixture.rail().parentNode, host, 'the rail moved into the Session host');
    assert.equal(fixture.rail().hidden, false);
    assert.equal(fixture.pane.dataset.sessionRail, 'hosted');
    target = null;
    rails.syncHosts();
    await flush();
    assert.equal(fixture.api.getMode(), 'hidden', 'another pane is hosted');
    assert.equal(fixture.rail().parentNode, fixture.pane, 'the rail went home');
    assert.equal(fixture.rail().hidden, true);
    assert.equal(fixture.pane.dataset.sessionRail, 'hidden');
    rails.configure({ getHost: null });
    target = host;
    rails.syncHosts();
    await flush();
    assert.equal(fixture.api.getMode(), 'hidden', 'with no getHost nothing is hosted');
  } finally {
    rails.configure({ getHost: hostInDocument });
    fixture.controller.abort();
  }
});

test('off screen (isShown false): a change waits, unfetched, and the rail catches up when shown', async () => {
  const fixture = createFixture({ sessionId: 'sess_shown' });
  await flush();
  let shown = false;
  try {
    rails.configure({ isShown: () => shown });
    const before = fixture.bridge.summaryCalls.length;
    fixture.bridge.emit({ schema_version: 1, session_id: 'sess_shown' });
    await sleep(200); await flush();
    assert.equal(fixture.bridge.summaryCalls.length, before, 'no read while the Session view is off screen');
    assert.equal(fixture.api.getMode(), 'hosted', 'it stays hosted: nothing moves');
    shown = true;
    rails.syncHosts();
    await flush();
    assert.equal(fixture.bridge.summaryCalls.length, before + 1, 'one catch-up read when shown');
  } finally {
    rails.configure({ isShown: null });
    fixture.controller.abort();
  }
});

/* Row 206 wave 3 (C21): Outputs and Changes route through the C3 API for this pane's session. */
function changesBridge(counts) {
  const bridge = createBridge({
    respond: (request) => ({
      schema_version: 1, ok: true, workspace_view: bridge.view, coordination_revision: 0,
      summary: summaryFor(request.session_id, {
        outputs: wrapper({ items: [{ artifact_id: 'art_1', display_name: 'flag-count.json', kind: 'document', availability: 'available' }, { artifact_id: 'art_2', display_name: 'old.png', kind: 'image', availability: 'missing' }], total_count: 5, next_cursor: null }),
        changes: wrapper({ workspace_id: 'w1', scope: 'working_tree', file_count: 2, additions: counts.additions, deletions: 6, ref: 'main', head: 'abc' }),
      }),
    }),
  });
  return bridge;
}

test('Outputs: a row opens that output in the detail pane by its artifact id; an output whose file is gone is muted and disabled', async () => {
  const f = await docked({ bridge: changesBridge({ additions: 17 }) });
  assert.equal(f.value('outputs'), '5');
  const [first, gone] = f.section('outputs').querySelectorAll('[data-rail-surface="outputs"]');
  assert.equal(first.textContent, 'flag-count.jsonDocument');
  first.click();
  assert.deepEqual(f.detail.calls.at(-1), { surface: 'outputs', ownerSessionId: 'sess_a', opener: first, pane: f.pane, resourceRef: 'art_1' });
  assert.deepEqual([gone.disabled, gone.title, gone.getAttribute('data-rail-resource')], [true, 'This output is no longer available.', 'art_2']);
  f.api.dispose();
});

test('Changes: the row and Review open the working tree; the menu reviews, opens Git and opens This chat for Undo, then gives focus back', async () => {
  const contextMenu = require('../renderer/inventory/context-menu.js');
  const counts = { additions: 17 };
  const f = await docked({ bridge: changesBridge(counts) });
  f.window.inventoryContextMenu = contextMenu;
  let git = 0;
  f.detail.openInGit = () => { git += 1; return true; };
  const section = () => f.section('changes');
  assert.equal(section().querySelector('[data-rail-section]'), null, 'one row, no fold');
  assert.equal(section().textContent.replace(/\s+/g, ' '), 'Changes+17 \u22126Review');
  const review = section().querySelector('[data-row-key="changes:review"]');
  review.click();
  assert.deepEqual(f.detail.calls.at(-1), { surface: 'changes', ownerSessionId: 'sess_a', opener: review, pane: f.pane });
  section().querySelector('[data-row-key="changes:main"]').click();
  assert.deepEqual(Object.keys(f.detail.calls.at(-1)).sort(), ['opener', 'ownerSessionId', 'pane', 'surface'], 'the row: the working tree, no scope');
  const caret = section().querySelector('[data-rail-changes-menu]');
  assert.deepEqual([caret.getAttribute('aria-label'), caret.title, caret.getAttribute('aria-haspopup'), caret.getAttribute('aria-expanded')], ['More review actions', 'More review actions', 'menu', 'false']);
  const items = () => [...f.doc.querySelectorAll('.inv-context-menu [role="menuitem"]')];
  caret.click();
  assert.deepEqual(items().map((node) => node.textContent), ['Review', 'Open in Git', 'Undo…']);
  assert.equal(caret.getAttribute('aria-expanded'), 'true');
  items()[2].click();
  assert.deepEqual(f.detail.calls.at(-1), { surface: 'changes', scope: 'this_chat', ownerSessionId: 'sess_a', opener: caret, pane: f.pane });
  assert.deepEqual([f.doc.activeElement, caret.getAttribute('aria-expanded')], [caret, 'false'], 'focus returns to the caret');
  caret.click();
  items()[1].click();
  assert.equal(git, 1, 'Open in Git');
  caret.click();
  items()[0].click();
  assert.deepEqual(f.detail.calls.at(-1), { surface: 'changes', ownerSessionId: 'sess_a', opener: caret, pane: f.pane }, 'Review: the working tree');
  // A repaint that replaces the row while the menu is open closes the menu; the new caret takes the focus.
  caret.click();
  assert.equal(items().length, 3);
  counts.additions = 18;
  f.api.refresh();
  await flush();
  assert.equal(items().length, 0, 'no menu left pointing at a detached caret');
  assert.equal(f.doc.activeElement, section().querySelector('[data-rail-changes-menu]'));
  assert.notEqual(f.doc.activeElement, caret);
  f.api.dispose();
});

test('focus survives a repaint on the gear and on a task\u2019s Stop (each keeps its own row key)', async () => {
  let runs = [{ id: 'job:aaaaaaaaaaaa', kind: 'command', label: 'npm test', startedAt: 1, canStop: true }];
  const f = await docked({ mountOptions: { getRunningRows: () => runs, openSettings: () => {} } });
  const stop = f.doc.querySelector('[data-row-key="run:job:aaaaaaaaaaaa:stop"]');
  stop.focus();
  runs = [...runs, { id: 'chat:b', kind: 'helper', label: 'second', startedAt: 2, canStop: false }];
  rails.syncHosts();
  assert.equal(f.doc.activeElement, f.doc.querySelector('[data-row-key="run:job:aaaaaaaaaaaa:stop"]'));
  f.doc.querySelector('[data-row-key="project:gear"]').focus();
  f.api.refresh();
  await flush();
  assert.equal(f.doc.activeElement.getAttribute('data-row-key'), 'project:gear');
  f.api.dispose();
});
