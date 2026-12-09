'use strict';
// new-test-file: the linked chat's page (renderer-linked-chat-page.js) is a new surface; the pane's tests are near their ceilings

/* Row 206 wave 6 (C33): a linked chat's page in Background tasks. Its model, first prompt and latest steps come from
   chatWorkspace.getLinkedChatDetail when the page opens and again every 1500 ms while the chat works; a message box
   sends through sessionRuntime.submit; Stop also cancels queued or paused work. jsdom, fake bridges, fake timers. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const owner = require('../renderer/features/renderer-background-tasks-panel.js');

const NOW = 1_800_000_000_000;
const POLL = 1500;
const isPoll = (ms) => ms >= POLL && ms <= 10000; // the page's re-read timer, backed off or not
const flush = async (n = 6) => { for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const chatItem = (sessionId, state, extra = {}) => ({ source_kind: 'linked_chat_turn', operation_id: `op_${sessionId}`, session_id: sessionId, state,
  title: `Chat ${sessionId}`, started_at: new Date(NOW - 30_000).toISOString(), finished_at: null, ...extra });
const detail = (extra = {}) => ({ schema_version: 1, ok: true, session_id: 's1', linked_session_id: 'kid1', title: 'Chat kid1', model: null,
  reasoning_effort: null, started: true, prompt: null, steps: [], step_count: 0, work: null, sampled_at: new Date(NOW).toISOString(), ...extra });
const words = (node) => node.textContent.replace(/\s+/g, ' ').trim();

function harness({ items = [chatItem('kid1', 'running')], read = () => detail(), runtime = true, submit, cancel, stopSession } = {}) {
  const dom = new JSDOM('<body><div id="artifactReviewPanel" class="artifact-review-panel"><div data-artifact-panel-title-slot></div><div id="host"></div></div></body>', { pretendToBeVisual: true });
  const win = dom.window;
  const doc = win.document;
  const panelEl = doc.getElementById('artifactReviewPanel');
  const state = { currentSessionId: 's1', ui: { artifactReview: { mode: 'artifact', enabled: false } }, features: { featureFlags: { session_runtime: runtime } } };
  const calls = { detail: [], submit: [], cancel: [], stop: [], open: [] };
  let seq = 0;
  const timeouts = new Map();
  const intervals = new Map();
  let summaryItems = items;
  let summaryPush = null;
  win.jennyShell = {
    backgroundJobs: { getState: async () => ({ jobs: [] }), onChanged: () => () => {}, kill: async () => ({ ok: true }) },
    chatWorkspace: {
      getSummary: async (request) => ({ ok: true, summary: { session_id: request.session_id, background_tasks: { state: 'available', data: { items: summaryItems } } } }),
      onChanged: (fn) => { summaryPush = fn; return () => {}; },
      getLinkedChatDetail: (request) => { calls.detail.push(request); return Promise.resolve(read(request, calls.detail.length)); },
    },
    sessionRuntime: {
      ...(runtime ? { submit: (payload) => { calls.submit.push(payload); return Promise.resolve((submit || (() => ({ ok: true })))(payload, calls.submit.length)); } } : {}),
      cancel: (payload) => { calls.cancel.push(payload); return Promise.resolve((cancel || (() => ({ ok: true })))(payload)); },
    },
  };
  const surface = { previewContent: doc.getElementById('host') };
  let panel = null;
  panel = owner.createBackgroundTasksPanel({
    state, windowRef: win, dom: { artifactReviewPanel: panelEl },
    openArtifactRail: (mode) => Object.assign(state.ui.artifactReview, { mode, enabled: true }),
    renderArtifactReviewPanel: () => {
      if (state.ui.artifactReview.mode !== 'background_tasks' || !state.ui.artifactReview.enabled) return;
      panel.renderRailContent(surface);
      panelEl.querySelector('[data-artifact-panel-title-slot]').innerHTML = panel.titleHtml();
    },
    toggleArtifactReview: () => { state.ui.artifactReview.enabled = false; },
    claimOwner: () => {}, getPanelSessionId: () => state.currentSessionId, openSession: (id) => calls.open.push(id),
    stopSession: async (id) => { calls.stop.push(id); return stopSession ? stopSession(id) : true; },
    setTimeoutImpl: (fn, ms) => { seq += 1; timeouts.set(seq, { fn, ms }); return seq; }, clearTimeoutImpl: (id) => timeouts.delete(id),
    setIntervalImpl: (fn, ms) => { seq += 1; intervals.set(seq, { fn, ms }); return seq; }, clearIntervalImpl: (id) => intervals.delete(id),
    now: () => NOW,
  });
  panel.bind();
  const $ = (selector) => panelEl.querySelector(selector);
  return {
    win, doc, panelEl, panel, calls, state, $, timeouts, intervals,
    pushItems: async (next) => { summaryItems = next; summaryPush({ session_id: 's1' }); for (const [id, entry] of [...timeouts]) if (entry.ms === 120) { timeouts.delete(id); entry.fn(); } await flush(); },
    pendingPolls: () => [...timeouts.values()].filter((entry) => isPoll(entry.ms)).length,
    pollDelays: () => [...timeouts.values()].map((entry) => entry.ms).filter(isPoll),
    runPolls: async () => { for (const [id, entry] of [...timeouts]) if (isPoll(entry.ms)) { timeouts.delete(id); entry.fn(); } await flush(); },
    type: (text) => { const field = $('[data-bgt-message-field]'); field.value = text; return field; },
    key: (field, key, extra = {}) => { const event = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }); field.dispatchEvent(event); return event; },
    close: () => { panel.dispose(); win.close(); },
  };
}

async function openPage(options, request = {}) {
  const h = harness(options);
  await h.panel.open({ sessionId: 's1', taskId: 'chat:kid1', ...request });
  await flush();
  return h;
}

test('opening a linked chat\'s page reads its detail once with the exact request and draws the prompt in a Task section', async () => {
  const h = await openPage({ read: () => detail({ prompt: { text: 'Fix the flaky retry test', truncated: false } }) });
  assert.deepEqual(h.calls.detail, [{ schema_version: 1, session_id: 's1', linked_session_id: 'kid1' }]);
  const section = h.$('[data-bgt-task-section]');
  assert.equal(words(section.querySelector('.subagent-section-heading')), 'Task');
  assert.equal(section.querySelector('.subagent-task-text').textContent, 'Fix the flaky retry test');
  h.close();
});

const sections = (h) => ({ task: h.$('[data-bgt-task-section]'), steps: h.$('[data-bgt-steps-section]') });
const LONG = 'Line one of a long task.\nLine two.\nLine three.\nLine four hides behind Show all.';

test('the header: title row with Stop, the status words with the model and "{effort} effort" only when known, then Linked chat', async () => {
  const h = await openPage({ read: () => detail({ model: 'qwen3-32b', reasoning_effort: 'medium', title: 'Fix the retry' }) });
  assert.equal(h.$('.subagent-detail-titlerow .subagent-detail-title').textContent, 'Fix the retry');
  assert.ok(h.$('.subagent-detail-titlerow [data-bgt-stop="chat:kid1"]'), 'Stop sits in the title row');
  assert.match(words(h.$('[data-bgt-status]')), /^Running · 0:30 · qwen3-32b · medium effort$/);
  assert.equal(h.$('.subagent-detail-access').textContent, 'Linked chat');
  assert.equal(h.$('[data-bgt-open-chat]').textContent, 'Open chat');
  h.close();
  const bare = await openPage({ read: () => detail({ model: null, reasoning_effort: null }) });
  assert.match(words(bare.$('[data-bgt-status]')), /^Running · 0:30$/);
  bare.close();
  const modelOnly = await openPage({ read: () => detail({ model: 'm1' }) });
  assert.match(words(modelOnly.$('[data-bgt-status]')), /^Running · 0:30 · m1$/);
  modelOnly.close();
});

test('Task: left out when the prompt is the title; a short one has no toggle; a long one clamps with Show all / Show less that survives a re-read', async () => {
  const same = await openPage({ read: () => detail({ prompt: { text: 'Chat kid1', truncated: false } }) });
  assert.equal(sections(same).task.children.length, 0, 'the prompt only repeats the title');
  same.close();
  const short = await openPage({ read: () => detail({ prompt: { text: 'Fix it', truncated: false } }) });
  assert.equal(short.$('.subagent-task-text').className, 'subagent-task-text');
  assert.equal(short.$('[data-bgt-task-toggle]'), null);
  short.close();
  const h = await openPage({ read: () => detail({ prompt: { text: LONG, truncated: false } }) });
  const text = () => h.$('[data-bgt-task-section] .subagent-task-text');
  assert.ok(text().classList.contains('subagent-task-preview'), 'clamped to three lines');
  assert.equal(text().textContent, LONG);
  const toggle = () => h.$('[data-bgt-task-toggle]');
  assert.equal(toggle().textContent, 'Show all');
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  toggle().focus();
  toggle().click();
  assert.equal(toggle().textContent, 'Show less');
  assert.equal(toggle().getAttribute('aria-expanded'), 'true');
  assert.equal(text().classList.contains('subagent-task-preview'), false);
  assert.equal(h.doc.activeElement, toggle(), 'focus stays on the toggle');
  await h.runPolls();
  assert.equal(toggle().getAttribute('aria-expanded'), 'true', 'the state survives a re-read');
  assert.equal(text().classList.contains('subagent-task-preview'), false);
  toggle().click();
  assert.equal(toggle().textContent, 'Show all');
  h.close();
  const wide = await openPage({ read: () => detail({ prompt: { text: 'x'.repeat(241), truncated: false } }) });
  assert.ok(wide.$('[data-bgt-task-toggle]'), 'over 240 characters');
  wide.close();
  const cut = await openPage({ read: () => detail({ prompt: { text: 'Cut by the service', truncated: true } }) });
  assert.equal(cut.$('.subagent-task-text').textContent, 'Cut by the service…', 'the full text ends with the ellipsis');
  assert.ok(cut.$('[data-bgt-task-toggle]'), 'a truncated prompt can always be shown whole');
  cut.close();
});

test('Steps: one row each with a dot by status, the tool and its muted summary, and "{count} earlier steps" first when some are not shown', async () => {
  const steps = [{ tool_name: 'read_file', summary: 'src/a.js', status: 'completed' }, { tool_name: 'run_command', summary: 'npm test', status: 'running' }, { tool_name: 'write_file', summary: null, status: 'failed' }];
  const h = await openPage({ read: () => detail({ steps, step_count: 5 }) });
  const rows = [...h.panelEl.querySelectorAll('[data-bgt-steps-section] .background-tasks-step')];
  assert.deepEqual(rows.map((row) => row.querySelector('.subagent-step-name').textContent), ['read_file', 'run_command', 'write_file']);
  assert.deepEqual(rows.map((row) => row.querySelector('.status-dot').className.replace('status-dot status-dot--', '')), ['ok', 'active', 'error']);
  assert.equal(rows[0].querySelector('.subagent-step-target').textContent, 'src/a.js');
  assert.equal(rows[2].querySelector('.subagent-step-target'), null, 'no summary, no muted text');
  assert.equal(h.$('[data-bgt-steps-section] .subagent-section-heading').textContent, 'Steps');
  assert.equal(h.$('[data-bgt-steps-section] .background-tasks-earlier').textContent, '2 earlier steps');
  h.close();
  const all = await openPage({ read: () => detail({ steps: steps.slice(0, 1), step_count: 1 }) });
  assert.equal(all.$('.background-tasks-earlier'), null);
  all.close();
  const none = await openPage({ read: () => detail() });
  assert.equal(sections(none).steps.children.length, 0, 'no steps, no section');
  none.close();
});

test('a re-read patches the steps in place: the page, its scroll and the focused control stay', async () => {
  let n = 0;
  const h = await openPage({ read: () => { n += 1; return detail({ steps: [{ tool_name: `step${n}`, summary: '', status: 'running' }], step_count: n }); } });
  const page = h.$('[data-bgt-detail]');
  const field = h.$('[data-bgt-message-field]');
  field.focus();
  await h.runPolls();
  assert.equal(h.$('[data-bgt-detail]'), page, 'the same page element');
  assert.equal(h.$('[data-bgt-message-field]'), field);
  assert.equal(h.doc.activeElement, field, 'focus stays in the box');
  assert.equal(h.$('.subagent-step-name').textContent, 'step2');
  h.close();
});

test('reads: one when the page opens, every 1500 ms only while the chat works, one at a time, and none left after Back or dispose', async () => {
  const h = await openPage({});
  assert.equal(h.calls.detail.length, 1);
  assert.equal(h.pendingPolls(), 1);
  await h.runPolls();
  assert.equal(h.calls.detail.length, 2);
  assert.equal(h.pendingPolls(), 1, 'working: the next read is armed');
  h.$('[data-bgt-back]').click();
  assert.equal(h.pendingPolls(), 0);
  assert.equal(h.timeouts.size, 0, 'no timer is left on the list');
  await h.runPolls();
  assert.equal(h.calls.detail.length, 2, 'nothing reads after Back');
  h.close();
  assert.equal(h.timeouts.size, 0);
  assert.equal(h.intervals.size, 0);
  const done = await openPage({ items: [chatItem('kid1', 'completed', { finished_at: new Date(NOW).toISOString() })] });
  assert.equal(done.calls.detail.length, 1);
  assert.equal(done.pendingPolls(), 0, 'a finished chat with no open work is read once');
  done.close();
  const paused = await openPage({ items: [chatItem('kid1', 'completed', { finished_at: new Date(NOW).toISOString() })], read: () => detail({ work: { work_id: 'w1', status: 'paused', revision: 3 } }) });
  assert.equal(paused.pendingPolls(), 0, 'paused work is read once: only a person changes it');
  paused.close();
  const queued = await openPage({ items: [chatItem('kid1', 'completed', { finished_at: new Date(NOW).toISOString() })], read: () => detail({ work: { work_id: 'w1', status: 'running', revision: 3 } }) });
  assert.equal(queued.pendingPolls(), 1, 'running work keeps it live');
  queued.panel.dispose();
  assert.equal(queued.timeouts.size, 0, 'dispose leaves no timer');
  queued.win.close();
  let release = null;
  const slow = await openPage({ read: (_request, n) => (n === 1 ? detail() : new Promise((resolve) => { release = () => resolve(detail()); })) });
  await slow.runPolls();
  assert.equal(slow.calls.detail.length, 2);
  assert.equal(slow.pendingPolls(), 0, 'a read in flight arms no second one');
  release();
  await flush();
  assert.equal(slow.pendingPolls(), 1);
  slow.close();
});

test('reads: a session switch and a hidden document stop them; the chat settling reads once more', async () => {
  const h = await openPage({});
  h.state.currentSessionId = 's2';
  h.panel.renderRailContent({ previewContent: h.doc.getElementById('host') });
  assert.equal(h.$('[data-bgt-detail]'), null, 'the page is left');
  assert.equal(h.pendingPolls(), 0);
  h.close();
  const settle = await openPage({});
  assert.equal(settle.calls.detail.length, 1);
  await settle.pushItems([chatItem('kid1', 'completed', { finished_at: new Date(NOW).toISOString() })]);
  assert.equal(settle.calls.detail.length, 2, 'one read when it settles');
  assert.equal(settle.pendingPolls(), 0, 'and no more');
  await settle.pushItems([chatItem('kid1', 'completed', { finished_at: new Date(NOW).toISOString() })]);
  assert.equal(settle.calls.detail.length, 2);
  settle.close();
  const hidden = await openPage({});
  Object.defineProperty(hidden.doc, 'visibilityState', { configurable: true, get: () => 'hidden' });
  await hidden.runPolls();
  assert.equal(hidden.calls.detail.length, 1, 'a hidden document reads nothing');
  assert.equal(hidden.pendingPolls(), 0);
  hidden.close();
});

test('a refused or failed read keeps the last good detail; with none the page is title, status and Open chat', async () => {
  const answers = [detail({ model: 'm1', prompt: { text: 'Keep me', truncated: false }, steps: [{ tool_name: 'read_file', summary: 'a', status: 'completed' }], step_count: 1 }),
    { ok: false, reason: 'unavailable', error_code: 'CMP-X-0001', retryable: true }, new Error('boom'), { ok: true, linked_session_id: 'other' }];
  const h = await openPage({ read: (_request, n) => { const answer = answers[n - 1] || detail(); if (answer instanceof Error) return Promise.reject(answer); return answer; } });
  for (let i = 0; i < 3; i += 1) {
    await h.runPolls();
    assert.match(words(h.$('[data-bgt-status]')), /m1$/, `read ${i + 2} kept the model`);
    assert.equal(h.$('[data-bgt-task-section] .subagent-task-text').textContent, 'Keep me');
    assert.equal(h.$('.subagent-step-name').textContent, 'read_file');
    assert.deepEqual(h.pollDelays(), [[3000, 6000, 10000][i]], 'each refused read slows the next one, up to 10 s');
  }
  await h.runPolls();
  assert.deepEqual(h.pollDelays(), [POLL], 'a good read is back to 1500 ms');
  h.close();
  const none = await openPage({ read: () => ({ ok: false, reason: 'not_linked', error_code: 'CMP-X-0002', retryable: false }) });
  assert.equal(none.$('.subagent-detail-title').textContent, 'Chat kid1');
  assert.match(words(none.$('[data-bgt-status]')), /^Running · 0:30$/);
  assert.ok(none.$('[data-bgt-open-chat]'));
  assert.equal(sections(none).task.children.length + sections(none).steps.children.length, 0);
  assert.ok(none.$('[data-bgt-message-field]'), 'the box is still there');
  none.close();
});

test('the message box: three sentences, greyed before the first turn and when the session runtime is off', async () => {
  const idle = await openPage({ items: [chatItem('kid1', 'completed', { finished_at: new Date(NOW).toISOString() })] });
  assert.equal(idle.$('[data-bgt-message-note]').textContent, 'Goes to Chat kid1 as your message.');
  assert.equal(idle.$('[data-bgt-message-field]').disabled, false);
  assert.equal(idle.$('[data-bgt-send]').textContent, 'Send');
  assert.equal(idle.$('[data-bgt-message-field]').getAttribute('aria-label'), 'Message to Chat kid1');
  idle.close();
  const busy = await openPage({});
  assert.equal(busy.$('[data-bgt-message-note]').textContent, 'Chat kid1 is working. Your message starts its next turn.');
  assert.equal(busy.$('[data-bgt-message-field]').disabled, false, 'a busy chat still takes a message');
  busy.close();
  const work = await openPage({ items: [chatItem('kid1', 'queued')], read: () => detail({ work: { work_id: 'w1', status: 'running', revision: 2 } }) });
  assert.match(work.$('[data-bgt-message-note]').textContent, /is working/, 'running work counts');
  work.close();
  const fresh = await openPage({ read: () => detail({ started: false }) });
  assert.equal(fresh.$('[data-bgt-message-note]').textContent, 'This chat has not started yet.');
  assert.equal(fresh.$('[data-bgt-message-field]').disabled, true);
  assert.equal(fresh.$('[data-bgt-send]').disabled, true);
  fresh.type('hello');
  fresh.$('[data-bgt-send]').click();
  await flush();
  assert.deepEqual(fresh.calls.submit, [], 'nothing is sent before the first turn');
  fresh.close();
  const off = await openPage({ runtime: false });
  assert.equal(off.$('[data-bgt-message-note]').textContent, 'This chat cannot take a message from here.');
  assert.equal(off.$('[data-bgt-message-field]').disabled, true);
  assert.equal(off.$('[data-bgt-send]').disabled, true);
  off.close();
  const flagOff = await openPage({});
  flagOff.state.features.featureFlags.session_runtime = false;
  await flagOff.runPolls();
  assert.equal(flagOff.$('[data-bgt-message-field]').disabled, true, 'the flag turning off greys the same box');
  flagOff.close();
});

test('Enter sends the exact payload with a fresh linked_ key; Shift+Enter, an empty or blank message and the Send press behave', async () => {
  const h = await openPage({});
  const field = h.type('first message');
  const enter = h.key(field, 'Enter');
  await flush();
  assert.equal(enter.defaultPrevented, true);
  assert.equal(h.calls.submit.length, 1);
  const [sent] = h.calls.submit;
  assert.deepEqual(Object.keys(sent).sort(), ['idempotency_key', 'prompt', 'session_id', 'visible_prompt']);
  assert.equal(sent.session_id, 'kid1', 'to the linked chat, never the chat the pane is bound to');
  assert.match(sent.idempotency_key, /^linked_[A-Za-z0-9._-]{8,}$/);
  assert.equal(sent.prompt, 'first message');
  assert.equal(sent.visible_prompt, 'first message');
  assert.equal(field.value, '', 'cleared on success');
  assert.equal(h.$('[data-bgt-announce]').textContent, 'Sent.');
  assert.equal(h.calls.detail.length, 2, 'the detail is read again');
  const shift = h.key(h.type('two\nlines'), 'Enter', { shiftKey: true });
  await flush();
  assert.equal(shift.defaultPrevented, false, 'Shift+Enter is a new line');
  assert.equal(h.calls.submit.length, 1);
  h.key(h.type(''), 'Enter');
  h.key(h.type('  \n '), 'Enter');
  h.$('[data-bgt-send]').click();
  await flush();
  assert.equal(h.calls.submit.length, 1, 'empty and blank do nothing');
  h.type('second');
  h.$('[data-bgt-send]').click();
  await flush();
  assert.equal(h.calls.submit.length, 2);
  assert.notEqual(h.calls.submit[1].idempotency_key, sent.idempotency_key, 'a fresh key for each message');
  const composing = h.key(h.type('ime'), 'Enter', { isComposing: true });
  await flush();
  assert.equal(composing.defaultPrevented, false);
  assert.equal(h.calls.submit.length, 2, 'an IME composition keeps its Enter');
  const button = h.$('[data-bgt-send]');
  h.type('third');
  button.focus();
  button.click();
  await flush();
  assert.equal(h.calls.submit.length, 3);
  assert.equal(h.doc.activeElement, h.$('[data-bgt-message-field]'), 'a pressed Send gives the focus back to the box');
  const draft = h.key(h.type('a draft'), 'Escape');
  assert.equal(draft.defaultPrevented, true);
  assert.ok(h.$('[data-bgt-detail]'), 'Escape with a draft stays on the page');
  assert.equal(h.$('[data-bgt-message-field]').value, 'a draft', 'and keeps the draft');
  h.key(h.type(''), 'Escape');
  assert.equal(h.$('[data-bgt-detail]'), null, 'Escape in an empty box leaves the page');
  h.close();
});

test('a step status that names an object key is drawn as completed, and the page keeps reading', async () => {
  const h = await openPage({ read: () => detail({ steps: [{ tool_name: 'odd', summary: '', status: 'constructor' }], step_count: 1 }) });
  assert.equal(h.$('.subagent-step .sr-only').textContent, 'Completed');
  assert.equal(h.pendingPolls(), 1);
  h.close();
});

test('sending: the box is greyed while it is in flight, a thrown call is retried once with the same payload, a refusal keeps the text', async () => {
  let release = null;
  const flight = await openPage({ submit: () => new Promise((resolve) => { release = () => resolve({ ok: true }); }) });
  const field = flight.type('wait for me');
  field.focus();
  flight.key(field, 'Enter');
  await flush();
  assert.equal(field.disabled, true);
  assert.equal(flight.$('[data-bgt-send]').disabled, true);
  flight.key(field, 'Enter');
  await flush();
  assert.equal(flight.calls.submit.length, 1, 'one press, one send');
  release();
  await flush();
  assert.equal(field.disabled, false);
  assert.equal(flight.doc.activeElement, field, 'focus comes back to the box');
  flight.close();
  const retry = await openPage({ submit: (_payload, n) => { if (n === 1) throw new Error('lost'); return { ok: true }; } });
  retry.key(retry.type('again'), 'Enter');
  await flush();
  assert.equal(retry.calls.submit.length, 2);
  assert.deepEqual(retry.calls.submit[0], retry.calls.submit[1], 'the same payload, the same key');
  assert.equal(retry.$('[data-bgt-message-field]').value, '');
  retry.close();
  const twice = await openPage({ submit: () => { throw new Error('down'); } });
  twice.key(twice.type('keep this'), 'Enter');
  await flush();
  assert.equal(twice.calls.submit.length, 2, 'retried once, no more');
  assert.equal(twice.$('[data-bgt-message-field]').value, 'keep this');
  assert.equal(twice.$('[data-bgt-message-error]').textContent, 'The message was not sent. Try again.');
  assert.equal(twice.$('[data-bgt-message-error]').hidden, false);
  assert.equal(twice.$('[data-bgt-message-field]').disabled, false);
  twice.close();
  const refused = await openPage({ submit: () => ({ ok: false, reason: 'busy' }) });
  refused.key(refused.type('not now'), 'Enter');
  await flush();
  assert.equal(refused.calls.submit.length, 1, 'a refusal is not retried');
  assert.equal(refused.$('[data-bgt-message-field]').value, 'not now');
  assert.equal(refused.$('[data-bgt-message-error]').textContent, 'The message was not sent. Try again.');
  assert.equal(refused.$('[data-bgt-announce]').textContent, '');
  refused.close();
});

test('the draft survives every re-read and status patch, and is dropped on Back', async () => {
  const h = await openPage({});
  const field = h.type('half typed\nsecond line');
  await h.runPolls();
  await h.pushItems([chatItem('kid1', 'running', { title: 'Renamed' })]);
  await h.runPolls();
  assert.equal(h.$('[data-bgt-message-field]'), field, 'the field is never rebuilt');
  assert.equal(field.value, 'half typed\nsecond line');
  h.$('[data-bgt-back]').click();
  h.$('[data-bgt-open="chat:kid1"]').click();
  await flush();
  assert.equal(h.$('[data-bgt-message-field]').value, '', 'a new visit starts empty');
  h.close();
});

test('Stop: a running chat stops through stopSession; queued or paused work is cancelled with its id and revision', async () => {
  const running = await openPage({});
  running.$('[data-bgt-stop="chat:kid1"]').click();
  await flush();
  assert.deepEqual(running.calls.stop, ['kid1']);
  assert.deepEqual(running.calls.cancel, []);
  running.close();
  const failed = await openPage({ stopSession: () => false });
  const button = failed.$('[data-bgt-stop="chat:kid1"]');
  button.click();
  await flush();
  assert.equal(button.disabled, false);
  assert.equal(button.title, 'Could not stop this chat.');
  failed.close();
  const queued = await openPage({ items: [chatItem('kid1', 'queued')], read: (_request, n) => detail({ work: n === 1 ? { work_id: 'w_9', status: 'pending', revision: 4 } : null }) });
  assert.ok(queued.$('[data-bgt-stop="chat:kid1"]'), 'Stop for queued work');
  queued.$('[data-bgt-stop="chat:kid1"]').click();
  await flush();
  assert.deepEqual(queued.calls.cancel, [{ work_id: 'w_9', expected_revision: 4 }]);
  assert.deepEqual(queued.calls.stop, [], 'a turn that is not running is not stopped as one');
  assert.equal(queued.calls.detail.length, 2, 'the detail is read again');
  assert.equal(queued.$('[data-bgt-stop]'), null, 'nothing left to stop');
  queued.close();
  const paused = await openPage({ items: [chatItem('kid1', 'paused')], read: () => detail({ work: { work_id: 'w_2', status: 'paused', revision: 1 } }) });
  paused.$('[data-bgt-stop]').click();
  await flush();
  assert.deepEqual(paused.calls.cancel, [{ work_id: 'w_2', expected_revision: 1 }]);
  paused.close();
  const none = await openPage({ items: [chatItem('kid1', 'queued')], read: () => detail({ work: { work_id: 'w_3', status: 'running', revision: 1 } }) });
  assert.equal(none.$('[data-bgt-stop]'), null, 'running work with no turn is not stopped here');
  none.close();
});

test('Stop on stale work: revision_conflict re-reads and says "This task changed. Try again."; another refusal re-enables Stop with its title', async () => {
  let revision = 1;
  const stale = await openPage({ items: [chatItem('kid1', 'queued')], read: () => detail({ work: { work_id: 'w_1', status: 'pending', revision } }),
    cancel: (payload) => (payload.expected_revision === 1 ? { ok: false, error: { code: 'CMP-RUNTIME-0006', reason: 'revision_conflict' } } : { ok: true }) });
  revision = 2;
  stale.$('[data-bgt-stop]').click();
  await flush();
  assert.equal(stale.calls.detail.length, 2, 'the detail is read again');
  assert.equal(stale.$('.subagent-detail-titlerow .background-tasks-note').textContent, 'This task changed. Try again.');
  const again = stale.$('[data-bgt-stop]');
  assert.equal(again.disabled, false, 'Stop is there to try again');
  again.click();
  await flush();
  assert.deepEqual(stale.calls.cancel.map((call) => call.expected_revision), [1, 2], 'the second press carries the fresh revision');
  assert.equal(stale.$('.background-tasks-note'), null);
  stale.close();
  const refused = await openPage({ items: [chatItem('kid1', 'queued')], read: () => detail({ work: { work_id: 'w_1', status: 'pending', revision: 1 } }), cancel: () => ({ ok: false, reason: 'not_found' }) });
  const button = refused.$('[data-bgt-stop]');
  button.click();
  await flush();
  assert.equal(button.disabled, false);
  assert.equal(button.title, 'Could not stop this chat.');
  assert.equal(refused.$('.background-tasks-note'), null);
  refused.close();
});

test('hostile text in the title, prompt, model and steps is drawn as text, never as markup or an attribute', async () => {
  const evil = '<img src=x onerror=alert(1)>"\'><script>alert(2)</script>';
  const h = await openPage({ items: [chatItem('kid1', 'running', { title: evil })], read: () => detail({ title: evil, model: evil, reasoning_effort: evil, prompt: { text: evil + LONG, truncated: true },
    steps: [{ tool_name: evil, summary: evil, status: evil }], step_count: 3 }) });
  const page = h.$('[data-bgt-detail]');
  assert.equal(page.querySelector('img, script, b'), null);
  assert.equal([...page.querySelectorAll('*')].some((node) => [...node.attributes].some((attr) => attr.name.startsWith('on'))), false);
  assert.equal(h.$('.subagent-detail-title').textContent, evil);
  assert.ok(h.$('[data-bgt-task-section] .subagent-task-text').textContent.startsWith(evil));
  assert.equal(h.$('.subagent-step-name').textContent, evil);
  assert.equal(h.$('.subagent-step-target').textContent, evil);
  assert.equal(h.$('.subagent-step-target').getAttribute('title'), evil);
  assert.ok(words(h.$('[data-bgt-status]')).includes(`· ${evil}`));
  assert.equal(h.$('[data-bgt-message-field]').getAttribute('aria-label'), `Message to ${evil}`);
  assert.equal(h.$('[data-bgt-message-note]').textContent, `${evil} is working. Your message starts its next turn.`);
  h.close();
});
