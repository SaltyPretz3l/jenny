'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { REHOST_EVENT, createSubagentMonitorController } = require('../renderer/chat/renderer-subagent-monitor-controller');

const ONE_CHILD = { task_id: 'child-1', label: 'Inspect persistence', status: 'completed', summary: 'Done.' };
const TWO_CHILDREN = [
  { task_id: 'a', label: 'Survey renderer', status: 'completed', summary: 'Renderer done.' },
  { task_id: 'b', label: 'Survey sidecar', status: 'completed', summary: 'Sidecar done.' },
];

function messagesFor(tasks) {
  return [{ tool_result: {
    call_id: 'call-1',
    metadata: { subagent_batch_report: { status: 'completed', tasks } },
  } }];
}

const PAGE = `<!doctype html><body>
  <section id="chatView"><div id="chatThreadStage">
    <div class="chat-thread-shell"><button id="origin" data-subagent-open="call-1">Open</button></div>
    <aside id="subagentInspector" hidden aria-hidden="true"></aside>
  </div></section>
  <div id="ideChatDock"></div>
  <aside id="artifactReviewPanel"></aside>
</body>`;

/* The panel's side of the pull contract, reduced to what the controller sees:
 * it stores the handle, writes the markup the handle returns, and calls the
 * handle back when it ends the record. */
function fakeRail(doc) {
  const rail = {
    PANEL_ID: 'artifactReviewPanel',
    calls: [],
    handle: null,
    page: '',
    open(request) {
      rail.calls.push(['open', request.key, request.page]);
      rail.handle = request.handle;
      rail.page = request.page;
      rail.repaint();
      return true;
    },
    setPage(page) { rail.page = page; },
    repaint() {
      const parts = rail.handle?.panelMarkup?.();
      if (!parts) return;
      doc.getElementById('artifactReviewPanel').innerHTML = `<div class="subagent-monitor-shell" data-subagent-page="${rail.page}">${parts.header}${parts.body}${parts.footer}</div>`;
    },
    close({ handle }) {
      rail.calls.push(['close']);
      if (handle === rail.handle) rail.handle = null;
      doc.getElementById('artifactReviewPanel').innerHTML = '';
    },
  };
  return rail;
}

function setup({ tasks = [ONE_CHILD], rail = false, dock = false, bareAside = false, extra = {} } = {}) {
  const dom = new JSDOM(PAGE, { pretendToBeVisual: true });
  const doc = dom.window.document;
  const inspector = doc.getElementById('subagentInspector');
  if (bareAside) inspector.removeAttribute('id');
  if (dock) doc.getElementById('ideChatDock').appendChild(doc.getElementById('chatThreadStage'));
  const railStub = rail ? fakeRail(doc) : null;
  let messages = messagesFor(tasks);
  const state = { currentSessionId: 'session-1' };
  const controller = createSubagentMonitorController({
    state,
    windowRef: dom.window,
    documentRef: doc,
    inspector,
    rail: railStub,
    getMessages: () => messages,
    ...extra,
  });
  controller.bind();
  return {
    dom, doc, inspector, controller, rail: railStub, state,
    setTasks(next) { messages = messagesFor(next); },
    setMessages(next) { messages = next; },
    dispose() { controller.dispose(); dom.window.close(); },
  };
}

test('without a panel rail the pane\'s aside hosts the monitor: one child lands on its drill-in', () => {
  const rig = setup();
  const origin = rig.doc.getElementById('origin');
  origin.click();
  assert.equal(rig.inspector.hidden, false);
  assert.equal(rig.inspector.getAttribute('aria-hidden'), 'false');
  assert.equal(origin.getAttribute('aria-expanded'), 'true');
  assert.equal(origin.getAttribute('aria-controls'), 'subagentInspector', 'the card controls the aside that hosts the monitor');
  assert.equal(rig.inspector.querySelector('.subagent-monitor-shell').getAttribute('data-subagent-page'), 'detail');
  assert.ok(rig.inspector.querySelector('[data-subagent-back]'), 'the drill-in offers Back');
  assert.equal(rig.doc.querySelectorAll('#subagentInspector').length, 1);
  rig.dispose();
});

test('several children land on the tree; selecting drills in and Back returns to the tree', () => {
  const rig = setup({ tasks: TWO_CHILDREN });
  rig.doc.getElementById('origin').click();
  const shell = () => rig.inspector.querySelector('.subagent-monitor-shell');
  assert.equal(shell().getAttribute('data-subagent-page'), 'tree');
  assert.equal(rig.inspector.querySelectorAll('[data-subagent-select]').length, 2, 'one selectable row per child');
  rig.inspector.querySelector('[data-subagent-select="b"]').click();
  assert.equal(shell().getAttribute('data-subagent-page'), 'detail');
  assert.match(shell().textContent, /Sidecar done\./);
  rig.inspector.querySelector('[data-subagent-back]').click();
  assert.equal(shell().getAttribute('data-subagent-page'), 'tree');
  assert.equal(rig.doc.activeElement.getAttribute('data-subagent-select'), 'b', 'focus returns to the child that was open');
  rig.dispose();
});

test('Escape closes the monitor and restores focus to the origin trigger', () => {
  const rig = setup();
  const origin = rig.doc.getElementById('origin');
  origin.focus();
  origin.click();
  const event = new rig.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  rig.inspector.querySelector('[data-subagent-close]').dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(rig.inspector.hidden, true);
  assert.equal(rig.doc.activeElement, origin);
  assert.equal(origin.getAttribute('aria-expanded'), 'false');
  rig.dispose();
});

test('reconcile repaints changed evidence when the evidence count is unchanged', () => {
  const evidence = (relativePath) => ({ ...ONE_CHILD, evidence: [{ relative_path: relativePath, summary: 'Evidence.' }] });
  const rig = setup({ tasks: [evidence('first.js')] });
  rig.doc.getElementById('origin').click();
  assert.equal(rig.doc.querySelector('.subagent-evidence-title').textContent, 'first.js');
  rig.setTasks([evidence('second.js')]);
  assert.equal(rig.controller.reconcile(), true);
  assert.equal(rig.doc.querySelector('.subagent-evidence-title').textContent, 'second.js');
  assert.equal(rig.controller.reconcile(), false, 'unchanged state repaints nothing');
  rig.dispose();
});

test('split view: an id suffix keeps the aside and its ids unique to the pane', () => {
  const rig = setup({ bareAside: true, extra: { idSuffix: '-pane1' } });
  const origin = rig.doc.getElementById('origin');
  origin.click();
  assert.equal(rig.inspector.id, 'subagentInspector-pane1');
  assert.equal(origin.getAttribute('aria-controls'), 'subagentInspector-pane1');
  assert.equal(rig.doc.getElementById(rig.inspector.getAttribute('aria-labelledby'))?.tagName, 'H2');
  assert.ok([...rig.inspector.querySelectorAll('[id]')].every((node) => node.id.endsWith('-pane1')), 'every rendered id is suffixed');
  rig.controller.close();
  assert.equal(rig.inspector.hidden, true);
  rig.dispose();
});

test('with a panel rail the controller hands its markup to the panel and leaves the aside alone', () => {
  const rig = setup({ tasks: TWO_CHILDREN, rail: true });
  const origin = rig.doc.getElementById('origin');
  origin.click();
  assert.deepEqual(rig.rail.calls[0], ['open', 'call-1', 'tree'], 'the rail is asked to open on the tree page');
  const panelShell = rig.doc.querySelector('#artifactReviewPanel .subagent-monitor-shell');
  assert.ok(panelShell, 'the panel pulled the markup');
  assert.equal(rig.inspector.hidden, true, 'the in-stage aside stays hidden');
  assert.equal(rig.inspector.innerHTML, '');
  assert.equal(origin.getAttribute('aria-controls'), 'artifactReviewPanel');
  assert.equal(origin.getAttribute('aria-expanded'), 'true');

  // Drill-in re-pulls with the detail page.
  rig.controller.select('a');
  assert.equal(rig.rail.page, 'detail');
  assert.match(rig.doc.querySelector('#artifactReviewPanel').textContent, /Renderer done\./);
  rig.controller.back();
  assert.equal(rig.rail.page, 'tree');

  // The panel forwards keys; Escape is consumed and closes through the rail.
  const escape = new rig.dom.window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
  rig.rail.handle.handleKeydown(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(rig.rail.calls.at(-1)[0], 'close');
  assert.equal(rig.doc.querySelector('#artifactReviewPanel .subagent-monitor-shell'), null);
  assert.equal(origin.getAttribute('aria-expanded'), 'false');
  rig.dispose();
});

test('a first Open before any artifact surface exists builds the rail instead of using the aside', () => {
  const rig = setup({ tasks: TWO_CHILDREN });
  const lateRail = fakeRail(rig.doc);
  let ensureCalls = 0;
  rig.dom.window.rendererEnsureSubagentRail = () => {
    ensureCalls += 1;
    rig.dom.window.rendererSubagentRailHost = lateRail;
    return lateRail;
  };
  const origin = rig.doc.getElementById('origin');
  origin.click();
  assert.equal(ensureCalls, 1);
  assert.deepEqual(lateRail.calls[0], ['open', 'call-1', 'tree']);
  assert.ok(rig.doc.querySelector('#artifactReviewPanel .subagent-monitor-shell'), 'the panel hosts the monitor');
  assert.equal(rig.inspector.hidden, true, 'the in-stage aside is not used in Chat');
  assert.equal(origin.getAttribute('aria-controls'), 'artifactReviewPanel');
  rig.dispose();
});

test('the panel ending the record (released) resets the controller without touching focus', () => {
  const rig = setup({ rail: true });
  const origin = rig.doc.getElementById('origin');
  origin.click();
  assert.equal(origin.getAttribute('aria-expanded'), 'true');
  rig.rail.handle.released();
  assert.equal(origin.getAttribute('aria-expanded'), 'false');
  assert.equal(rig.rail.handle.panelMarkup(), null, 'a released controller offers no markup');
  assert.equal(rig.controller.render(), false);
  rig.dispose();
});

test('a stage in the IDE dock hosts the monitor in its own aside; rehost follows the stage back to Chat', () => {
  const rig = setup({ rail: true, dock: true });
  const origin = rig.doc.getElementById('origin');
  origin.click();
  assert.equal(rig.rail.calls.length, 0, 'the dock has no artifact panel, so the rail is not asked');
  assert.equal(rig.inspector.hidden, false);
  assert.ok(rig.inspector.querySelector('.subagent-monitor-shell'));
  assert.equal(origin.getAttribute('aria-controls'), 'subagentInspector');

  // The stage leaves the dock (view switch): the monitor moves to the panel.
  rig.doc.getElementById('chatView').appendChild(rig.doc.getElementById('chatThreadStage'));
  rig.dom.window.dispatchEvent(new rig.dom.window.Event(REHOST_EVENT));
  assert.deepEqual(rig.rail.calls[0], ['open', 'call-1', 'detail']);
  assert.ok(rig.doc.querySelector('#artifactReviewPanel .subagent-monitor-shell'));
  assert.equal(rig.inspector.hidden, true, 'the aside cleared');
  assert.equal(origin.getAttribute('aria-controls'), 'artifactReviewPanel');
  rig.dispose();
});

test('a refused panel open degrades to the in-stage aside', () => {
  const rig = setup({ rail: true });
  rig.rail.open = () => false;
  rig.doc.getElementById('origin').click();
  assert.equal(rig.inspector.hidden, false);
  assert.ok(rig.inspector.querySelector('.subagent-monitor-shell'));
  assert.equal(rig.doc.getElementById('origin').getAttribute('aria-controls'), rig.inspector.id || 'subagentInspector', 'the card controls the host in use');
  rig.dispose();
});

test('Copy writes the saved answer through the shell clipboard and announces it', async () => {
  const rig = setup({ tasks: [{ ...ONE_CHILD, answer: 'The full answer.' }] });
  const written = [];
  rig.dom.window.jennyShell = { clipboard: { writeText: async (text) => { written.push(text); } } };
  rig.doc.getElementById('origin').click();
  const copy = rig.inspector.querySelector('[data-subagent-copy]');
  assert.ok(copy, 'the answer offers Copy');
  copy.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(written, ['The full answer.']);
  assert.equal(rig.inspector.querySelector('[data-subagent-copy-status]').textContent, 'Copied');
  assert.equal(copy.textContent.trim(), 'Copied');
  rig.dispose();
});

test('the Overview | Transcript switch flips the drill-in through the control\'s own change event', () => {
  const transcript = [{ kind: 'text', text: 'A note.' }, { kind: 'tool', call_id: 'c', tool: 'grep_search', display: 'Grep Search', status: 'completed', input: '{"pattern":"x"}', output: 'a.md:1:x' }];
  const rig = setup({ tasks: [{ ...ONE_CHILD, transcript }] });
  rig.doc.getElementById('origin').click();
  assert.ok(rig.inspector.querySelector('[data-subagent-view]'), 'the switch shows');
  assert.equal(rig.inspector.querySelector('.subagent-transcript'), null, 'Overview first');
  // The inventory's segmented handlers turn a click or arrow key into this event.
  const flip = (value) => rig.inspector.querySelector('[data-subagent-view]')
    .dispatchEvent(new rig.dom.window.CustomEvent('inv-segmented-change', { bubbles: true, detail: { value } }));
  const focused = [], proto = rig.dom.window.HTMLElement.prototype, { focus } = proto;
  proto.focus = function (options) { focused.push(options); focus.call(this, options); };
  flip('transcript');
  assert.deepEqual(focused.at(-1), { preventScroll: true }, 'focus leaves a running transcript at its newest step');
  assert.ok(rig.inspector.querySelector('.subagent-transcript'), 'Transcript after the change');
  assert.equal(rig.doc.activeElement?.getAttribute('data-value'), 'transcript', 'focus follows the choice');
  flip('overview');
  assert.equal(rig.inspector.querySelector('.subagent-transcript'), null, 'and back');
  const left = new rig.dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true });
  rig.inspector.querySelector('[data-subagent-view] [data-value="overview"]').dispatchEvent(left);
  assert.ok(rig.inspector.querySelector('.subagent-detail-title'), 'ArrowLeft on the switch is not "back"');
  rig.dispose();
});

const LIVE = () => [{ agent_status_steps: [
  { source: 'subagent_batch', toolCallId: 'call-1', childTaskId: 'a', childOrdinal: 1, childCount: 2, childLabel: 'Survey renderer', status: 'running', startedAt: 1_000, updatedAt: 1_500 },
  { source: 'subagent_batch', toolCallId: 'call-1', childTaskId: 'b', childOrdinal: 2, childCount: 2, childLabel: 'Survey sidecar', status: 'running', startedAt: 1_000, updatedAt: 1_500 },
] }];
const answered = (tasks) => ({ tool_result: { call_id: 'call-1', metadata: { subagent_batch_report: { status: 'completed', tasks } } } });
const tooLarge = { tool_result: { call_id: 'call-1', metadata: { _externalized: true, preview: '{"result_kind":' } } };
const closeCalls = (rig) => rig.rail.calls.filter((call) => call[0] === 'close').length;

test('live children then the full terminal report: the panel stays open and shows each answer', () => {
  const rig = setup({ rail: true });
  rig.setMessages(LIVE());
  rig.doc.getElementById('origin').click();
  assert.ok(rig.doc.querySelector('#artifactReviewPanel .subagent-monitor-shell'));
  rig.setMessages([...LIVE(), answered(TWO_CHILDREN.map((task) => ({ ...task, answer: `Full answer from ${task.task_id}.` })))]);
  rig.controller.reconcile();
  assert.equal(closeCalls(rig), 0);
  rig.controller.select('b');
  assert.match(rig.doc.querySelector('#artifactReviewPanel').textContent, /Full answer from b\./);
  rig.dispose();
});

test('live children then an externalized result: the panel stays open, settled, with the too-large note', () => {
  const rig = setup({ rail: true });
  rig.setMessages(LIVE());
  rig.doc.getElementById('origin').click();
  assert.equal(rig.doc.querySelectorAll('#artifactReviewPanel [data-subagent-select]').length, 2);
  // The live steps are not persisted: the tool result lands alone.
  rig.setMessages([tooLarge]);
  rig.controller.reconcile();
  assert.equal(closeCalls(rig), 0, 'the panel is not closed');
  const text = rig.doc.querySelector('#artifactReviewPanel').textContent;
  assert.match(text, /Helper details were too large to show here/);
  assert.equal(rig.doc.querySelectorAll('#artifactReviewPanel [data-subagent-select]').length, 2, 'both children stay listed');
  assert.doesNotMatch(text, /Running/);
  rig.dispose();
});

test('a settled panel stays when the messages lose its children', () => {
  const rig = setup({ rail: true });
  rig.setMessages([...LIVE(), answered(TWO_CHILDREN)]);
  rig.doc.getElementById('origin').click();
  rig.setMessages([]);
  rig.controller.reconcile();
  assert.equal(closeCalls(rig), 0);
  assert.ok(rig.doc.querySelector('#artifactReviewPanel .subagent-monitor-shell'));
  assert.ok(rig.rail.handle.panelMarkup(), 'a later pull still gets the last parts');
  rig.dispose();
});

test('a still-running panel whose children vanish closes rather than show Running forever', () => {
  const rig = setup({ rail: true });
  rig.setMessages(LIVE());
  rig.doc.getElementById('origin').click();
  rig.setMessages([]);
  rig.controller.reconcile();
  assert.equal(closeCalls(rig), 1);
  rig.dispose();
});

test('switching sessions and Escape still close it', () => {
  const rig = setup({ rail: true });
  rig.setMessages(LIVE());
  rig.doc.getElementById('origin').click();
  rig.state.currentSessionId = 'session-2';
  rig.setMessages([]);
  rig.controller.reconcile();
  assert.equal(rig.rail.calls.at(-1)[0], 'close', 'a session change closes');
  assert.equal(rig.doc.querySelector('#artifactReviewPanel .subagent-monitor-shell'), null);
  rig.state.currentSessionId = 'session-1';
  rig.setMessages(LIVE());
  rig.doc.getElementById('origin').click();
  const escape = new rig.dom.window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
  rig.rail.handle.handleKeydown(escape);
  assert.equal(rig.rail.calls.at(-1)[0], 'close');
  rig.dispose();
});

// ---- Row 257 2C: one helper detail, from live frames or from the helper's own session ----------------------------------

const sessionDetail = require('../renderer/chat/renderer-subagent-session-detail');
const controls = require('../renderer/chat/renderer-subagent-controls');

const flush = async (n = 10) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const BACKGROUND_TASK = { task_id: 'child-1', helper_id: 'work-1', ordinal: 1, label: 'Survey renderer', status: 'background', summary: 'Moved to the background.' };
const HELPER = (extra = {}) => ({
  helperSessionId: 'hs-1', workId: 'work-1', title: 'Survey the renderer', state: 'running', background: true, model: 'glimmer', provider: 'local', effort: 'low',
  startedAt: 1_000, endedAt: null, lastStep: null, terminalReason: '', toolCallId: 'call-1', ordinal: 1, prompt: { text: 'Read a.js and report.', truncated: false },
  steps: [{ tool_name: 'read_file', summary: 'a.js', status: 'completed' }], stepCount: 1, answer: null, lastCall: { kind: 'tool', call_id: 'c1', tool: 'read_file', display: 'Read File', status: 'running', input: '{"path":"src/a.js"}' }, answerTruncated: false,
  usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, ...extra,
});

// The timers of the window the controller runs in: nothing fires until the test runs it.
function fakeClock(win) {
  let next = 1;
  const pending = new Map();
  win.setTimeout = (fn, ms) => { const id = next++; pending.set(id, { fn, ms }); return id; };
  win.clearTimeout = (id) => { pending.delete(id); };
  return {
    pending: (ms) => [...pending.values()].filter((entry) => ms === undefined || entry.ms === ms),
    run(ms) { const hit = [...pending.entries()].find(([, entry]) => entry.ms === ms); if (!hit) return false; pending.delete(hit[0]); hit[1].fn(); return true; },
  };
}

function withSession(rig, { helpers = [HELPER()], detail = HELPER(), stop, withControls = false } = {}) {
  const calls = { list: [], detail: [], stop: [], message: [] };
  const listeners = new Set();
  const handles = { helpers, detail, stop };
  const win = rig.dom.window;
  const clock = fakeClock(win);
  win.jennyShell = { subagentControl: {
    listHelpers: async (request) => { calls.list.push(request); return { ok: true, helpers: handles.helpers }; },
    getHelperDetail: async (request) => { calls.detail.push(request); return handles.detail ? { ok: true, helper: handles.detail } : { ok: false, reason: 'not_found' }; },
    stopBackground: async (request) => { calls.stop.push(request); return handles.stop ? handles.stop(request) : { ok: true, outcomes: [{ helperSessionId: request.helperSessionIds[0], outcome: 'stopped' }] }; },
    messageHelper: async (request) => { calls.message.push(request); return { ok: true, status: 'queued', actionId: request.actionId }; },
    onChanged: (handler) => { listeners.add(handler); return () => listeners.delete(handler); },
  } };
  win.rendererSubagentSessionDetail = sessionDetail;
  if (withControls) win.rendererSubagentControls = controls;
  return { calls, clock, handles, emit: (event) => listeners.forEach((fn) => fn(event)), listeners };
}

test('a background child shows its session\'s steps and answer', async () => {
  const rig = setup({ tasks: [BACKGROUND_TASK] });
  const bridge = withSession(rig);
  rig.doc.getElementById('origin').click();
  await flush();
  assert.deepEqual(bridge.calls.list, [{ sessionId: 'session-1' }], 'one list read for the open');
  assert.deepEqual(bridge.calls.detail, [{ sessionId: 'session-1', helperSessionId: 'hs-1' }]);
  const shell = () => rig.inspector.querySelector('.subagent-monitor-shell');
  assert.match(shell().querySelector('.subagent-now-step').textContent, /Reading.*a\.js/, 'its newest call, by name');
  assert.match(shell().textContent, /glimmer/, 'the model line');
  assert.match(shell().textContent, /15 tokens/, 'usage');
  assert.match(shell().textContent, /Running/, 'live again, not "Running in the background"');
  assert.ok(rig.inspector.querySelector('[data-subagent-view]'), 'the tabs show for a live helper');
  assert.equal(bridge.clock.pending(1500).length, 1, 'a live helper is read again after 1500 ms');
  // The helper finishes: the control event re-reads, the answer is sanitized markdown, never literal asterisks.
  bridge.handles.detail = HELPER({ state: 'completed', endedAt: 9_000, answer: '**Found** the <b>bug</b>.' });
  bridge.emit({ kind: 'helper_finished', sessionId: 'session-1' });
  assert.equal(bridge.clock.run(200), true, 'the list read is debounced');
  await flush();
  const answer = shell().querySelector('.subagent-answer');
  assert.ok(answer, 'the answer shows once it exists');
  assert.equal(answer.querySelector('strong')?.textContent, 'Found');
  assert.doesNotMatch(answer.textContent, /\*\*/);
  assert.equal(answer.querySelector('b'), null, 'markup in the answer is sanitized');
  assert.match(shell().textContent, /Completed/);
  const reads = bridge.calls.detail.length;
  await flush();
  assert.equal(bridge.clock.pending(1500).length, 0, 'a settled helper is not polled');
  assert.equal(bridge.calls.detail.length, reads);
  rig.dispose();
});

test('a helper title with markup stays text', async () => {
  const rig = setup({ tasks: [BACKGROUND_TASK] });
  withSession(rig, { detail: HELPER({ title: '<img src=x onerror=alert(1)>', prompt: { text: '<script>x</script>', truncated: false } }) });
  rig.doc.getElementById('origin').click();
  await flush();
  assert.equal(rig.inspector.querySelector('img'), null);
  assert.equal(rig.inspector.querySelector('script'), null);
  assert.match(rig.inspector.querySelector('.subagent-detail-title').textContent, /<img src=x onerror=alert\(1\)>/);
  rig.dispose();
});

test('a closed or hidden monitor reads nothing', async () => {
  const rig = setup({ tasks: [BACKGROUND_TASK] });
  const bridge = withSession(rig);
  let hidden = true;
  Object.defineProperty(rig.doc, 'hidden', { configurable: true, get: () => hidden });
  rig.doc.getElementById('origin').click();
  await flush();
  assert.equal(bridge.calls.detail.length, 0, 'a hidden pane does not read the helper');
  assert.equal(bridge.clock.pending(1500).length, 0, 'and has no poll timer');
  hidden = false;
  rig.doc.dispatchEvent(new rig.dom.window.Event('visibilitychange'));
  await flush();
  assert.equal(bridge.calls.detail.length, 1, 'shown again, it catches up at once');
  assert.equal(bridge.clock.pending(1500).length, 1);
  hidden = true;
  rig.doc.dispatchEvent(new rig.dom.window.Event('visibilitychange'));
  assert.equal(bridge.clock.pending(1500).length, 0, 'hidden again, the poll timer is cleared');
  hidden = false;
  rig.controller.close();
  assert.equal(bridge.clock.pending(1500).length, 0, 'closed, nothing ticks');
  assert.equal(bridge.listeners.size, 0, 'and the control channel is left');
  rig.dispose();
});

test('Stop on a background helper goes by session and its outcome is said in the live region and the notice', async () => {
  const outcomes = { stopped: 'Helper stopped.', stopping: 'Stopping…', already_finished: 'That helper already finished.', refused: 'Not stopped: stopping is turned off.' };
  for (const [outcome, words] of Object.entries(outcomes)) {
    const rig = setup({ tasks: [BACKGROUND_TASK] });
    const bridge = withSession(rig, { withControls: true, stop: (request) => ({ ok: true, outcomes: [{ helperSessionId: request.helperSessionIds[0], outcome, reason: outcome === 'refused' ? 'disabled' : undefined }] }) });
    rig.doc.getElementById('origin').click();
    await flush();
    const stop = rig.inspector.querySelector('[data-subagent-stop]');
    assert.ok(stop && stop.getAttribute('aria-disabled') !== 'true', 'Stop is enabled for a running background helper');
    stop.click();
    await flush();
    assert.deepEqual(bridge.calls.stop, [{ sessionId: 'session-1', helperSessionIds: ['hs-1'] }]);
    assert.equal(rig.inspector.querySelector('[data-subagent-announce]').textContent, words, `live region: ${outcome}`);
    assert.equal(rig.inspector.querySelector('.subagent-detail-notice')?.textContent, words, `notice: ${outcome}`);
    rig.dispose();
    controls.dispose();
  }
});

test('Send goes to the helper by session, with its draft kept per work id', async () => {
  const rig = setup({ tasks: [BACKGROUND_TASK] });
  const bridge = withSession(rig, { withControls: true });
  rig.doc.getElementById('origin').click();
  await flush();
  const field = rig.inspector.querySelector('textarea[data-subagent-message]');
  assert.equal(field.getAttribute('data-subagent-message'), 'work-1', 'the draft is keyed by the work id');
  field.value = 'also check b.js';
  field.dispatchEvent(new rig.dom.window.Event('input', { bubbles: true }));
  assert.equal(controls.getDraft('work-1'), 'also check b.js');
  rig.inspector.querySelector('[data-subagent-message-send]').click();
  await flush();
  assert.equal(bridge.calls.message.length, 1);
  assert.deepEqual([bridge.calls.message[0].sessionId, bridge.calls.message[0].helperSessionId, bridge.calls.message[0].text], ['session-1', 'hs-1', 'also check b.js']);
  assert.equal(controls.getDraft('work-1'), '', 'sent: the draft is gone');
  rig.dispose();
  controls.dispose();
});

test('openHelperSession opens a runtime-only helper on its own session, one child, on its drill-in', async () => {
  const rig = setup({ tasks: [] });
  const bridge = withSession(rig, { helpers: [], detail: HELPER({ helperSessionId: 'hs-9', workId: 'work-9', title: 'Runtime helper', background: false }) });
  assert.equal(rig.controller.isShowing('session-1'), false);
  assert.equal(await rig.controller.openHelperSession('hs-9', { origin: 'helpers' }), true);
  assert.equal(rig.controller.isShowing('session-1'), true, 'open on this chat');
  assert.equal(rig.controller.isShowing('session-2'), false, 'and only this chat');
  const shell = rig.inspector.querySelector('.subagent-monitor-shell');
  assert.equal(shell.getAttribute('data-subagent-page'), 'detail');
  assert.equal(rig.inspector.querySelector('.subagent-detail-title').textContent, 'Runtime helper');
  assert.match(shell.querySelector('.subagent-now-step').textContent, /Reading.*a\.js/);
  assert.ok(rig.inspector.querySelector('textarea[data-subagent-message]:not([disabled])'), 'a live helper takes a message');
  assert.equal(rig.inspector.querySelector('[data-subagent-stop]').getAttribute('aria-disabled'), 'true', 'a foreground helper cannot be stopped alone');
  assert.deepEqual(bridge.calls.detail[0], { sessionId: 'session-1', helperSessionId: 'hs-9' });
  rig.controller.close();
  assert.equal(rig.controller.isShowing('session-1'), false);
  bridge.handles.detail = HELPER({ helperSessionId: 'hs-8', workId: 'work-8', title: 'Another helper' });
  assert.equal(await rig.controller.openHelperSession('hs-8'), true, 'a second helper opens');
  assert.equal(rig.inspector.querySelector('.subagent-detail-title').textContent, 'Another helper');
  bridge.handles.detail = null;
  rig.controller.close();
  assert.equal(await rig.controller.openHelperSession('hs-gone'), false, 'a helper the bridge does not know does not open');
  assert.equal(rig.controller.isShowing('session-1'), false);
  rig.dispose();
});

test('Diff is disabled with its reason for a read-only helper and shows the worktree for a writing one', async () => {
  const transcript = [{ kind: 'text', text: 'A note.' }];
  const reader = setup({ tasks: [{ ...ONE_CHILD, transcript }] });
  reader.doc.getElementById('origin').click();
  const diff = reader.inspector.querySelector('[data-subagent-view] [data-value="diff"]');
  assert.ok(diff?.disabled, 'read-only: Diff is disabled');
  assert.equal(diff.getAttribute('title'), 'This helper can only read, so it has no changes.');
  reader.dispose();

  const worktree = { kept: true, branch: 'wt/survey', path: 'C:/work/survey', files_changed: 2, insertions: 5, deletions: 1, commits: 1 };
  const writer = setup({ tasks: [{ ...ONE_CHILD, transcript, worktree }] });
  writer.doc.getElementById('origin').click();
  const option = writer.inspector.querySelector('[data-subagent-view] [data-value="diff"]');
  assert.ok(option && !option.disabled, 'a writing helper can show Diff');
  assert.doesNotMatch(writer.inspector.textContent, /Kept on branch/, 'with the tabs, the worktree is the Diff tab\'s');
  writer.inspector.querySelector('[data-subagent-view]').dispatchEvent(new writer.dom.window.CustomEvent('inv-segmented-change', { bubbles: true, detail: { value: 'diff' } }));
  assert.match(writer.inspector.textContent, /Kept on branch wt\/survey\. Files changed: 2\./);
  assert.equal(writer.doc.activeElement?.getAttribute('data-value'), 'diff', 'focus follows the chosen option');
  writer.inspector.querySelector('[data-subagent-view]').dispatchEvent(new writer.dom.window.CustomEvent('inv-segmented-change', { bubbles: true, detail: { value: 'overview' } }));
  assert.doesNotMatch(writer.inspector.textContent, /Kept on branch/);
  assert.equal(writer.doc.activeElement?.getAttribute('data-value'), 'overview');
  writer.dispose();
});

test('the Helpers list opens a helper by its session through the pane\'s monitor', async () => {
  const { openHelperRun } = require('../renderer/features/renderer-subagent-rail');
  const rig = setup({ tasks: [] });
  withSession(rig, { helpers: [], detail: HELPER({ helperSessionId: 'hs-7', workId: 'work-7', title: 'Listed helper', access: 'write', write: { kind: 'worktree', branch: 'jenny-helper/a', outcome: '', needsAttention: true } }) });
  rig.dom.window.rendererSubagentMonitors = new Map([[0, rig.controller]]);
  const panes = [{ sessionId: 'session-1' }];
  assert.equal(openHelperRun({ doc: rig.doc, panes, sessionId: 'session-1', helperSessionId: 'hs-7', view: 'diff' }), true, "as the merge card's Review edits asks");
  await flush();
  assert.deepEqual(['.subagent-detail-title', '[data-subagent-view] [aria-checked="true"]'].map((selector) => rig.inspector.querySelector(selector).textContent.trim()), ['Listed helper', 'Diff']);
  assert.equal(openHelperRun({ doc: rig.doc, panes, sessionId: 'session-1', key: 'nothing-here' }), false, 'a delegation target still needs its delegation');
  rig.dom.window.rendererSubagentMonitors = new Map([[0, {}]]);
  assert.equal(openHelperRun({ doc: rig.doc, panes, sessionId: 'session-1', helperSessionId: 'hs-7' }), false, 'no monitor to take it');
  rig.dispose();
});

test('Open as full chat (2F): a running helper says why; a settled one confirms, opens its chat by id and closes the monitor', async () => {
  const rig = setup({ tasks: [] });
  const bridge = withSession(rig, { helpers: [], detail: HELPER({ helperSessionId: 'hs-9', workId: 'work-9' }) });
  const win = rig.dom.window;
  const [asked, opened] = [[], []];
  rig.state.harness = { agentActions: { loadSessions: async () => {}, setActiveView: () => {}, openSession: async (id) => { opened.push(id); } } };
  win.rendererSubagentOpenChat = require('../renderer/chat/renderer-subagent-open-chat');
  win.rendererIdeConfirmDialog = { createIdeConfirmDialog: () => ({ confirm: async () => true }) };
  win.inventoryHelpOverlay = { createHelpOverlay: () => ({}) };
  win.jennyShell.subagentControl.openAsChat = async (request) => { asked.push(request); return { ok: true, chatSessionId: 'hs-9' }; };
  assert.equal(await rig.controller.openHelperSession('hs-9'), true);
  const button = () => rig.inspector.querySelector('[data-subagent-open-chat]');
  button().click();
  await flush();
  assert.equal(rig.inspector.querySelector('[data-subagent-announce]').textContent, 'Available when this helper finishes.');
  assert.deepEqual(asked, [], 'a disabled button asks nothing');
  bridge.handles.detail = HELPER({ helperSessionId: 'hs-9', workId: 'work-9', state: 'completed', endedAt: 9_000 });
  bridge.emit({ kind: 'helper_finished', sessionId: 'session-1' });
  assert.equal(bridge.clock.run(200), true);
  await flush();
  assert.equal(button().hasAttribute('aria-disabled'), false, 'settled: enabled');
  button().click();
  await flush();
  assert.deepEqual([asked, opened, rig.controller.isShowing('session-1')], [[{ sessionId: 'session-1', helperSessionId: 'hs-9' }], ['hs-9'], false]);
  rig.dispose();
});
