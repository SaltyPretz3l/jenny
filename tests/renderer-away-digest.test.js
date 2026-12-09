'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createAwayDigestReader, createAwayDigestWidget } = require('../renderer/features/renderer-dashboard-widget-away-digest');
const actionButton = require('../renderer/inventory/action-button');

const SEEN_KEY = 'jenny.ui.awayDigest.seenAt';
const SESSION_SEEN_KEY = 'jenny.ui.awayDigest.seenBySession';
const MARKUP = '<section class="dashboard-card" data-widget-id="away-digest">'
  + '<div class="dashboard-card__body"></div></section>'
  + '<div id="workspace"><div id="conversationGroups"></div></div>';
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function flush(times = 5) {
  for (let index = 0; index < times; index += 1) await tick();
}

function work(overrides = {}) {
  return {
    work_id: 'w1', session_id: 's1', status: 'completed',
    created_at: new Date(Date.now() - 7200000).toISOString(),
    updated_at: new Date(Date.now() - 180000).toISOString(),
    ...overrides,
  };
}

function session(id, title) {
  return { id, title };
}

function makeStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  const writes = [];
  return {
    values,
    writes,
    getItem: (key) => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => { values.set(key, String(value)); writes.push([key, String(value)]); },
  };
}

function harness(options = {}) {
  const dom = new JSDOM(MARKUP, { url: 'https://jenny.local/' });
  const { window } = dom;
  let visibility = options.visibility || 'visible';
  Object.defineProperty(window.document, 'visibilityState', { configurable: true, get: () => visibility });
  const timers = { timeouts: [], intervals: 0 };
  window.setTimeout = (fn, delay) => {
    const handle = { fn, delay, cleared: false };
    timers.timeouts.push(handle);
    return handle;
  };
  window.clearTimeout = (handle) => { handle.cleared = true; };
  window.setInterval = () => { timers.intervals += 1; return 1; };
  const calls = { snapshot: [], work: [], usage: [] };
  const sourceRows = options.work || [];
  window.jennyShell = {
    sessionRuntime: {
      getSnapshot: (params) => {
        calls.snapshot.push(params);
        return Promise.resolve().then(() => options.getSnapshot
          ? options.getSnapshot(params, calls.snapshot.length)
          : { ok: true, work: sourceRows });
      },
      getWork: (params) => {
        calls.work.push(params);
        return Promise.resolve().then(() => options.getWork
          ? options.getWork(params)
          : { ok: true, work: { attempt: { stream_id: `stream-${params.work_id}` } } });
      },
    },
    usage: {
      getSnapshot: (params) => {
        calls.usage.push(params);
        return Promise.resolve().then(() => options.getUsage
          ? options.getUsage(params)
          : { recent_turns: options.usageRows || [] });
      },
    },
  };
  const state = options.state || {
    sessions: options.sessions || [],
    ui: { activeView: options.activeView || 'chat' },
    currentSessionId: options.currentSessionId || '',
  };
  const storage = options.storage || makeStorage();
  const logs = [];
  const errors = [];
  const openCalls = [];
  let changes = 0;
  let widget = null;
  const body = window.document.querySelector('.dashboard-card__body');
  const reader = createAwayDigestReader({
    windowRef: window,
    documentRef: window.document,
    state,
    storage,
    callbacks: {
      appendClientLog: (level, event, data) => logs.push([level, event, data]),
      onChanged: () => {
        changes += 1;
        if (options.autoRender !== false && widget) widget.render(body, {});
      },
    },
  });
  widget = createAwayDigestWidget({
    reader,
    actionButton,
    documentRef: window.document,
    setTimeoutImpl: window.setTimeout,
    clearTimeoutImpl: window.clearTimeout,
    callbacks: {
      openSession: (id) => {
        openCalls.push(id);
        if (options.openSession) return options.openSession(id);
        return undefined;
      },
      appendClientLog: (level, event, data) => logs.push([level, event, data]),
      showComposerActionError: (error, title) => errors.push([error, title]),
    },
  });
  return {
    dom, window, document: window.document, state, storage, calls, timers, logs, errors, openCalls,
    reader, widget, body,
    setVisibility: (value) => { visibility = value; },
    render: () => widget.render(body, {}),
    button: (action) => body.querySelector(`[data-digest-action="${action}"]`),
    rows: () => [...body.querySelectorAll('.away-digest__row')],
    row: (id) => body.querySelector(`[data-digest-key="work:${id}"]`),
    changes: () => changes,
    close: () => { reader.dispose(); window.close(); },
  };
}

test('refresh and render own no clock on the read path', async () => {
  const h = harness({ work: [work()], sessions: [session('s1', 'Chat one')] });
  await h.reader.refresh();
  h.render();
  assert.equal(h.timers.timeouts.length, 0);
  assert.equal(h.timers.intervals, 0);
  h.close();
});

test('one Chats-panel arrival reads one page and no token detail', async () => {
  const h = harness({ work: [work()], sessions: [session('s1', 'Chat one')] });
  h.reader.onChromePass();
  await flush();
  assert.deepEqual(h.calls.snapshot, [{ limit: 100, cursor: null }]);
  assert.deepEqual(h.calls.work, []);
  assert.deepEqual(h.calls.usage, []);
  h.close();
});

test('rows render title, right-side outcome metadata, and deleted sessions honestly', async () => {
  const now = Date.now();
  const h = harness({
    work: [
      work({ work_id: 'ok', session_id: 's1', updated_at: new Date(now - 60000).toISOString() }),
      work({ work_id: 'bad', session_id: 's2', status: 'failed', updated_at: new Date(now - 120000).toISOString() }),
      work({ work_id: 'stop', session_id: 's3', status: 'cancelled', updated_at: new Date(now - 180000).toISOString() }),
      work({ work_id: 'gone', session_id: 'gone', updated_at: new Date(now - 240000).toISOString() }),
    ],
    sessions: [session('s1', 'Completed chat'), session('s2', 'Failed chat'), session('s3', 'Cancelled chat')],
  });
  await h.reader.refresh();
  h.render();
  assert.equal(h.row('ok').querySelector('.away-digest__title').textContent, 'Completed chat');
  assert.equal(h.row('ok').querySelector('.away-digest__meta').textContent.includes('Finished'), false);
  assert.match(h.row('ok').querySelector('.away-digest__time').textContent, /ago|just now/);
  assert.equal(h.row('bad').querySelector('.away-digest__outcome--failed').textContent, 'Failed');
  assert.equal(h.row('stop').querySelector('.away-digest__outcome--cancelled').textContent, 'Cancelled');
  const gone = h.row('gone').querySelector('.away-digest__title--gone');
  assert.equal(gone.tagName, 'SPAN');
  assert.equal(gone.textContent, 'Chat deleted');
  assert.equal(h.row('gone').querySelector('button'), null);
  h.close();
});

test('an empty digest uses the Home empty-state and no Mark all seen control', async () => {
  const h = harness({ work: [] });
  await h.reader.refresh();
  h.render();
  assert.equal(h.body.querySelector('.dashboard-empty-note').textContent, 'Nothing finished since you last looked.');
  assert.equal(h.button('seen'), null);
  h.close();
});

test('Show all expands the page and Mark all seen writes its newest listed timestamp', async () => {
  const now = Date.now();
  const rows = Array.from({ length: 12 }, (_, index) => work({
    work_id: `w${index}`,
    updated_at: new Date(now - (index + 1) * 60000).toISOString(),
  }));
  const h = harness({ work: rows, sessions: [session('s1', 'Chat one')] });
  await h.reader.refresh();
  h.render();
  assert.equal(h.rows().length, 8);
  assert.equal(h.button('show-all').textContent, 'Show all 12');
  h.button('show-all').click();
  assert.equal(h.rows().length, 12);
  h.button('seen').click();
  await flush();
  assert.equal(h.storage.values.get(SEEN_KEY), rows[0].updated_at);
  assert.equal(h.rows().length, 0);
  assert.equal(h.calls.snapshot.length, 1, 'Mark all seen filters the page in hand; it never reads');
  h.close();
});

test('Open switches directly and its per-session cursor leaves other chats unseen', async () => {
  const now = Date.now();
  const h = harness({
    work: [
      work({ work_id: 'w1', session_id: 's1', updated_at: new Date(now - 60000).toISOString() }),
      work({ work_id: 'w2', session_id: 's2', updated_at: new Date(now - 120000).toISOString() }),
    ],
    sessions: [session('s1', 'One'), session('s2', 'Two')],
  });
  await h.reader.refresh();
  h.render();
  h.row('w1').querySelector('[data-digest-action="open"]').click();
  await flush();
  assert.deepEqual(h.openCalls, ['s1']);
  assert.equal(h.row('w1'), null);
  assert.ok(h.row('w2'));
  const cursor = JSON.parse(h.storage.values.get(SESSION_SEEN_KEY));
  assert.ok(Date.parse(cursor.s1) >= now - 60000, 'opening a chat marks it seen up to now');
  assert.equal('s2' in cursor, false);
  assert.equal('getResult' in h.window.jennyShell.sessionRuntime, false);
  h.close();
});

test('Mark all seen parks focus on the card body, never document.body', async () => {
  const h = harness({ work: [work()], sessions: [session('s1', 'One')] });
  await h.reader.refresh();
  h.render();
  const seen = h.button('seen');
  seen.focus();
  seen.click();
  await flush();
  assert.equal(h.document.activeElement, h.body);
  assert.equal(h.body.contains(h.document.activeElement), true);
  assert.notEqual(h.document.activeElement, h.document.body);
  h.close();
});

test('the render key preserves identical DOM and ignores loading-only changes', async () => {
  let resolveRead;
  let reads = 0;
  const h = harness({
    sessions: [session('s1', 'One')],
    getSnapshot: () => {
      reads += 1;
      if (reads === 1) return { ok: true, work: [work()] };
      return new Promise((resolve) => { resolveRead = resolve; });
    },
  });
  await h.reader.refresh();
  h.render();
  const title = h.body.querySelector('.away-digest__title');
  title.dataset.probe = 'survives';
  h.render();
  assert.equal(h.body.querySelector('.away-digest__title'), title);
  const pending = h.reader.refresh();
  assert.equal(h.body.querySelector('.away-digest__title'), title, 'loading does not repaint');
  assert.equal(title.dataset.probe, 'survives');
  await tick();
  resolveRead({ ok: true, work: [work()] });
  await pending;
  h.close();
});

test('the in-progress line counts running, pending, and paused only', async () => {
  const h = harness({ work: [
    work({ work_id: 'run', status: 'running' }),
    work({ work_id: 'pending', status: 'pending' }),
    work({ work_id: 'paused', status: 'paused' }),
    work({ work_id: 'attention', status: 'needs_attention' }),
  ] });
  await h.reader.refresh();
  h.render();
  assert.equal(h.body.querySelector('.away-digest__progress').textContent, '3 still in progress');
  h.close();
});

test('requests kept for the owner get one line above the rest, and an answered one is not counted', async () => {
  const h = harness({ work: [work({ work_id: 'paused', status: 'paused' })] });
  await h.reader.refresh();
  h.render();
  assert.equal(h.body.querySelector('.away-digest__waiting'), null);
  h.state.parkedToolApprovals = new Map([
    ['p1', { parked_id: 'p1', status: 'parked' }], ['p2', { parked_id: 'p2', status: 'parked' }],
    ['p3', { parked_id: 'p3', status: 'approved' }],
  ]);
  h.render();
  assert.equal(h.body.firstElementChild.textContent, '2 requests are waiting for your answer');
  h.state.parkedToolApprovals.delete('p2');
  h.render();
  assert.equal(h.body.querySelector('.away-digest__waiting').textContent, '1 request is waiting for your answer');
  h.state.parkedToolApprovals.clear();
  h.render();
  assert.equal(h.body.querySelector('.away-digest__waiting'), null);
  h.close();
});

test('chrome passes read once on panel arrival and never read Home', async () => {
  const h = harness();
  const workspace = h.document.getElementById('workspace');
  workspace.classList.add('panel-collapsed');
  h.reader.onChromePass();
  await flush();
  assert.equal(h.calls.snapshot.length, 0);
  workspace.classList.remove('panel-collapsed');
  h.reader.onChromePass();
  await flush();
  assert.equal(h.calls.snapshot.length, 1);
  h.reader.onChromePass();
  h.reader.onChromePass();
  await flush();
  assert.equal(h.calls.snapshot.length, 1);
  h.state.ui.activeView = 'home';
  workspace.classList.add('panel-collapsed');
  h.reader.onChromePass();
  workspace.classList.remove('panel-collapsed');
  h.reader.onChromePass();
  await flush();
  assert.equal(h.calls.snapshot.length, 1);
  h.close();
});

test('a visible active chat is synchronized as watched during a read', async () => {
  const now = Date.now();
  const h = harness({
    currentSessionId: 's1',
    work: [
      work({ work_id: 'w1', session_id: 's1', updated_at: new Date(now - 60000).toISOString() }),
      work({ work_id: 'w2', session_id: 's2', updated_at: new Date(now - 120000).toISOString() }),
    ],
    sessions: [session('s1', 'One'), session('s2', 'Two')],
  });
  await h.reader.refresh();
  h.render();
  assert.equal(h.row('w1'), null);
  assert.ok(h.row('w2'));
  assert.ok(JSON.parse(h.storage.values.get(SESSION_SEEN_KEY)).s1);
  h.close();
});

function settledHarness(options = {}) {
  const now = Date.now();
  const rows = [
    work({ work_id: 'w1', session_id: 's1', status: 'running', updated_at: new Date(now - 60000).toISOString() }),
    work({ work_id: 'w2', session_id: 's1', status: 'pending', updated_at: new Date(now - 50000).toISOString() }),
  ];
  const h = harness({ activeView: 'home', sessions: [session('s1', 'Long run')],
    getSnapshot: () => ({ ok: true, work: rows.map((row) => ({ ...row })) }), ...options });
  const finish = (workId) => {
    const row = rows.find((entry) => entry.work_id === workId);
    row.status = 'completed';
    row.updated_at = new Date().toISOString();
  };
  const fireSettleTimers = async () => {
    h.timers.timeouts.filter((handle) => !handle.cleared && !handle.fired).forEach((handle) => {
      handle.fired = true;
      handle.fn();
    });
    await flush();
  };
  return { ...h, finish, fireSettleTimers };
}

test('runs that settle while Home is on screen re-read the digest once per burst', async () => {
  const h = settledHarness();
  await h.reader.refresh();
  h.render();
  assert.equal(h.body.querySelector('.away-digest__progress').textContent, '2 still in progress');
  assert.equal(h.rows().length, 0);
  assert.equal(h.calls.snapshot.length, 1);

  h.finish('w1');
  h.finish('w2');
  h.reader.onRunSettled({ kind: 'complete', payload: { sessionId: 's1', streamId: 'stream-1' } });
  h.reader.onRunSettled({ kind: 'complete', payload: { sessionId: 's1', streamId: 'stream-2' } });
  await h.fireSettleTimers();

  assert.equal(h.calls.snapshot.length, 1 + 1);
  assert.equal(h.body.querySelector('.away-digest__progress'), null);
  assert.ok(h.row('w1'));
  assert.ok(h.row('w2'));
  assert.equal(h.storage.values.has(SESSION_SEEN_KEY), false);
  h.close();
});

test('a run settling during an in-flight read re-reads after it, never joins it', async () => {
  let release = null;
  const h = settledHarness();
  await h.reader.refresh();
  const rows = [work({ work_id: 'w1', session_id: 's1', status: 'running' })];
  h.window.jennyShell.sessionRuntime.getSnapshot = (params) => {
    h.calls.snapshot.push(params);
    const answer = { ok: true, work: rows.map((row) => ({ ...row })) };
    if (h.calls.snapshot.length === 2) return new Promise((resolve) => { release = () => resolve(answer); });
    return Promise.resolve(answer);
  };
  const stale = h.reader.refresh();
  await flush();
  rows[0].status = 'completed';
  rows[0].updated_at = new Date().toISOString();
  h.reader.onRunSettled({ kind: 'complete', payload: { sessionId: 's1' } });
  await h.fireSettleTimers();
  assert.equal(h.calls.snapshot.length, 2);
  release();
  await stale;
  await flush();
  assert.equal(h.calls.snapshot.length, 3);
  h.render();
  assert.equal(h.body.querySelector('.away-digest__progress'), null);
  assert.ok(h.row('w1'));
  h.close();
});

test('a settled run reads nothing while neither Home nor the Chats panel is on screen', async () => {
  const h = settledHarness({ activeView: 'ide' });
  h.reader.onRunSettled({ kind: 'complete', payload: { sessionId: 's1' } });
  h.state.ui.activeView = 'home';
  h.setVisibility('hidden');
  h.reader.onRunSettled({ kind: 'error', payload: { sessionId: 's1' } });
  await h.fireSettleTimers();
  assert.equal(h.timers.timeouts.length, 0);
  assert.equal(h.calls.snapshot.length, 0);
  h.setVisibility('visible');
  h.reader.onRunSettled({ kind: 'complete', payload: { sessionId: 's1' } });
  h.reader.dispose();
  await h.fireSettleTimers();
  assert.equal(h.timers.timeouts[0].cleared, true);
  assert.equal(h.calls.snapshot.length, 0);
  h.window.close();
});

test('a settle heard before the runtime row turns terminal re-reads on a bounded backoff', async () => {
  const h = settledHarness();
  await h.reader.refresh();
  h.reader.onRunSettled({ kind: 'complete', payload: { sessionId: 's1' } });
  await h.fireSettleTimers();
  assert.equal(h.calls.snapshot.length, 2);
  h.render();
  assert.equal(h.body.querySelector('.away-digest__progress').textContent, '2 still in progress');
  h.finish('w1');
  await h.fireSettleTimers();
  assert.equal(h.calls.snapshot.length, 3);
  h.render();
  assert.equal(h.body.querySelector('.away-digest__progress').textContent, '1 still in progress');
  assert.ok(h.row('w1'));
  await h.fireSettleTimers();
  assert.equal(h.calls.snapshot.length, 3);
  assert.deepEqual(h.timers.timeouts.map((handle) => handle.delay), [250, 1000]);

  h.reader.onRunSettled({ kind: 'complete', payload: { sessionId: 'gone' } });
  for (let index = 0; index < 5; index += 1) await h.fireSettleTimers();
  assert.equal(h.calls.snapshot.length, 3 + 3);
  assert.deepEqual(h.timers.timeouts.slice(2).map((handle) => handle.delay), [250, 1000, 3000]);
  h.close();
});

// Row 175 F10 (D16): Team turns in the digest, through the Team notifier's accessor and the conversation intent.
async function withTeam(notices, run) {
  const previous = globalThis.rendererTeamNotify;
  const requests = [];
  const source = { notices };
  globalThis.rendererTeamNotify = { attention: () => ({ key: 'k', waiting: [], notices: source.notices }), request: (intent) => { requests.push(intent); return true; } };
  try { await run(requests, source); } finally { if (previous === undefined) delete globalThis.rendererTeamNotify; else globalThis.rendererTeamNotify = previous; }
}
const teamTurn = (id, notice, msAgo, over = {}) => ({ notice, teamId: 'team_one', projectId: 'project_p1', sessionId: 'sess_' + id, title: 'Team chat ' + id,
  where: 'Palette', at: Date.now() - msAgo, id, ...over });

test('a failed Team turn and a finished one show Team · project, the outcome and open in the Team tab; Mark all seen clears them', async () => {
  await withTeam([teamTurn('1', 'failed', 60000), teamTurn('2', 'finished', 120000, { title: '<img src=x onerror=alert(1)>' })], async (requests) => {
    const h = harness({ work: [work({ updated_at: new Date(Date.now() - 90000).toISOString() })], sessions: [session('s1', 'Chat one')] });
    await h.reader.refresh();
    h.render();
    assert.deepEqual(h.rows().map((row) => row.dataset.digestKey), ['team:team_one:1', 'work:w1', 'team:team_one:2']);
    const failed = h.body.querySelector('[data-digest-key="team:team_one:1"]');
    assert.equal(failed.querySelector('.away-digest__where').textContent, 'Team · Palette');
    assert.equal(failed.querySelector('.away-digest__where').getAttribute('dir'), 'auto');
    assert.equal(failed.querySelector('.away-digest__outcome--failed').textContent, 'Your turn failed');
    assert.equal(h.row('w1').querySelector('.away-digest__where'), null, 'a local row has no Team label');
    const finished = h.body.querySelector('[data-digest-key="team:team_one:2"]');
    assert.equal(finished.querySelector('.away-digest__outcome'), null, 'a finished turn shows no outcome word, as a local one');
    assert.equal(finished.querySelector('img'), null);
    assert.equal(finished.querySelector('.away-digest__title').textContent, '<img src=x onerror=alert(1)>');
    failed.querySelector('[data-digest-action="open"]').click();
    await flush();
    assert.deepEqual(requests, [{ kind: 'conversation', teamId: 'team_one', projectId: 'project_p1', sessionId: 'sess_1' }]);
    assert.deepEqual(h.openCalls, [], 'the local open callback never sees a Team conversation');
    assert.equal(h.body.querySelector('[data-digest-key="team:team_one:1"]'), null, 'an opened turn is seen');
    assert.notEqual(h.row('w1'), null);
    h.button('seen').click();
    assert.deepEqual(h.rows(), [], 'Mark all seen clears the Team turns too');
    h.close();
  });
});

test('a Team turn announced after the digest drew is added without a read', async () => {
  await withTeam([], async (_requests, source) => {
    const h = harness({ work: [], sessions: [] });
    await h.reader.refresh();
    h.render();
    assert.deepEqual(h.rows(), []);
    source.notices = [teamTurn('9', 'finished', 1000)];
    h.window.dispatchEvent(new h.window.Event('jenny:team-attention'));
    assert.deepEqual(h.rows().map((row) => row.dataset.digestKey), ['team:team_one:9']);
    assert.equal(h.calls.snapshot.length, 1, 'no extra runtime read');
    h.close();
  });
});
