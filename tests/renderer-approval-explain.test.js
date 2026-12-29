// new-test-file: row 289 adds the explanation module; its card-link cases live here because
// renderer-approval-block.test.js would pass 600 lines.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { renderApprovalBlock } = require('../renderer/chat/renderer-approval-block');
const { escapeHtml } = require('../shared/string-utils');

const moduleUnderTest = () => require('../renderer/chat/renderer-approval-explain');

const TEXT = { does: 'Deletes untracked files.', affects: 'Old build output.', if_allowed: 'The files are gone at once.' };
const answer = (extra) => ({ ok: true, explanation: TEXT, model: 'glimmer', local: true, provider: 'llama', request_truncated: false, ...extra });
const FOOT_END = ' · Only you see this, and it is not added to the chat.';

function card(id, extra) {
  return renderApprovalBlock({
    toolCallId: id, approvalId: `a-${id}`, toolName: 'fetch_url', displayToolName: 'Fetch', mode: 'inline', explainable: true, ...extra,
  });
}
const parkedCard = (id, extra) => card(id, { cardState: 'parked', parkedId: `p-${id}`, ...extra });
const fragment = (html) => new JSDOM(`<div id="root">${html}</div>`).window.document.getElementById('root');
const linkRef = (html) => fragment(html).querySelector('[data-approval-explain]')?.getAttribute('data-approval-explain') || '';
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeBridge() {
  const bridge = {
    explains: [], cancels: [], statuses: [],
    explainApproval: ({ ref }) => new Promise((resolve, reject) => bridge.explains.push({ ref, resolve, reject })),
    cancelApprovalExplain: ({ ref }) => { bridge.cancels.push(ref); return Promise.resolve({ ok: true }); },
    approvalExplainStatus: ({ ref }) => new Promise((resolve) => bridge.statuses.push({ ref, resolve })),
  };
  return bridge;
}

function rig(cards, options) {
  const dom = new JSDOM(`<!doctype html><body><div id="root">${cards.join('')}</div></body>`);
  const doc = dom.window.document;
  const root = doc.getElementById('root');
  const bridge = fakeBridge();
  const said = [];
  const timers = new Map();
  let timerId = 0;
  const explain = moduleUnderTest().createApprovalExplain({
    doc, bridge, announce: (message) => said.push(message),
    setTimeoutFn: (run, ms) => { timers.set(++timerId, { run, ms }); return timerId; },
    clearTimeoutFn: (id) => timers.delete(id),
    ...options,
  });
  const rows = () => Array.from(root.querySelectorAll('.approval-gap-row'));
  rows().forEach((row) => explain.decorate(row));
  const api = {
    dom, doc, root, bridge, said, timers, explain, rows,
    row: (index = 0) => rows()[index],
    link: (index = 0) => rows()[index].querySelector('[data-approval-explain]'),
    panel: (index = 0) => rows()[index].querySelector('.tool-approval-explain'),
    control: (name, index = 0) => rows()[index].querySelector(`[data-approval-explain-control="${name}"]`),
    press(node, { focus = true } = {}) {
      if (focus) node.focus();
      const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'target', { value: node });
      return explain.handleClick(event);
    },
    async answer(result, index = bridge.explains.length - 1) {
      bridge.explains[index].resolve(result);
      await flush();
    },
    tick() {
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      timer.run();
      return timer.ms;
    },
  };
  return api;
}

test('the link is the last fact of a live and a parked card, and the line shows even with no other fact', () => {
  for (const [html, ref] of [[card('c1'), 'a-c1'], [parkedCard('c2'), 'p-c2']]) {
    const items = fragment(html).querySelectorAll('.tool-approval-facts > li');
    const last = items[items.length - 1];
    assert.equal(last.getAttribute('data-approval-fact'), 'explain');
    const button = last.querySelector('button.tool-approval-why-btn');
    assert.equal(button.textContent, 'Explain this');
    assert.equal(button.getAttribute('title'), 'Ask Jenny what this does, what it affects and what happens if you allow it');
    assert.equal(button.getAttribute('data-approval-explain'), ref);
  }
  // A reason shown in full leaves no other fact for the line.
  assert.equal(fragment(card('c1', { reason: 'A rule of yours asks.' })).querySelectorAll('.tool-approval-facts > li').length, 1);
  const withWhy = card('c3', { reason: 'Tool policy requires approval: side-effecting tool defaults to ask' });
  assert.deepEqual(Array.from(fragment(withWhy).querySelectorAll('.tool-approval-fact'), (li) => li.getAttribute('data-approval-fact')),
    ['why', 'explain']);
});

test('no link on any other card, and without explainable the markup is unchanged', () => {
  const excluded = {
    paused: { cardState: 'paused' },
    inactive: { cardState: 'inactive' },
    resolved: { cardState: 'resolved', decision: 'allowed' },
    answered: { cardState: 'parked', parkedId: 'p-x', parkedAnswered: true },
    browser: { toolName: 'browser' },
    computer: { toolName: 'computer' },
    noAllow: { toolName: 'run_command', exactApproval: undefined },
    plan: { variant: 'plan' },
    cardMode: { mode: 'card' },
    noRef: { approvalId: '' },
    parkedWithoutId: { cardState: 'parked', parkedId: '' },
    notAsked: { explainable: false },
  };
  for (const [name, extra] of Object.entries(excluded)) {
    assert.equal(linkRef(card('x', extra)), '', name);
  }
  for (const extra of [{}, { cardState: 'parked', parkedId: 'p-x' }]) {
    const plain = card('x', { ...extra, explainable: undefined });
    assert.equal(plain.includes('approval-explain'), false);
    assert.equal(plain, card('x', { ...extra, explainable: false }));
    const stripped = card('x', extra).replace(/<li class="tool-approval-fact" data-approval-fact="explain">.*?<\/li>/, '')
      .replace('<ul class="tool-approval-facts"></ul>', '');
    assert.equal(stripped, plain, 'the link is the only difference');
  }
});

test('the gap row asks for the link through its setting, and helper cards in the dock under the flag and the bridge', (t) => {
  const { createApprovalGapMarkup } = require('../renderer/chat/renderer-turn-row-approval-gap-markup');
  const build = (settings, state) => createApprovalGapMarkup({
    settings, normalizeId: (value) => String(value || ''), escapeHtml, renderApprovalBlock,
    resolveProjectedRowCallId: (row) => row.call_id,
  }).buildApprovalGapMarkup({ call_id: 'c1', payload: { state, approval_id: 'a-c1', tool_name: 'fetch_url' } });
  assert.match(build({ isApprovalExplainable: () => true }, 'pending'), /data-approval-explain="a-c1"/);
  assert.doesNotMatch(build({}, 'pending'), /data-approval-explain/);
  assert.doesNotMatch(build({ isApprovalExplainable: () => true }, 'resolved'), /data-approval-explain/);

  const helper = require('../renderer/chat/renderer-helper-approval-card');
  const view = { parked_id: 'p1', session_id: 'h1', call_id: 'c9', tool_name: 'fetch_url', helper: { parent_session_id: 's1' } };
  const state = (flags) => ({ features: { featureFlags: flags }, parkedToolApprovals: new Map([['p1', view]]) });
  const held = globalThis.jennyShell;
  t.after(() => { globalThis.jennyShell = held; });
  globalThis.jennyShell = { tools: { explainApproval() {} } };
  assert.match(helper.dockCards(state({}), 's1')[0].markup, /data-approval-explain="p1"/);
  assert.doesNotMatch(helper.dockCards(state({ approval_explain: false }), 's1')[0].markup, /data-approval-explain/);
  assert.doesNotMatch(helper.cardMarkup(view), /data-approval-explain/, 'the helper detail has no link');
  globalThis.jennyShell = { tools: {} };
  assert.doesNotMatch(helper.dockCards(state({}), 's1')[0].markup, /data-approval-explain/);
});

test('pressing the link writes, then shows the three answers above the buttons, with focus following', async () => {
  const r = rig([card('c1', { toolName: 'run_command', alwaysAllowScope: { kind: 'exact' } })]);
  assert.equal(r.panel(), null, 'resting');
  assert.equal(r.press(r.link()), true);
  assert.deepEqual(r.bridge.explains.map((call) => call.ref), ['a-c1']);
  assert.equal(r.panel().querySelector('.tool-approval-explain-head > span').textContent, 'Jenny is writing an explanation');
  assert.equal(r.panel().getAttribute('role'), 'region');
  assert.equal(r.panel().getAttribute('aria-label'), 'Jenny’s explanation');
  assert.equal(r.panel().getAttribute('aria-live'), 'off', 'the card row is already a live region');
  assert.equal(r.panel().nextElementSibling.className, 'tool-approval-scope-note');
  assert.equal(r.doc.activeElement, r.control('stop'));
  assert.equal(r.press(r.link()), true);
  assert.equal(r.bridge.explains.length, 1, 'one at a time');
  r.control('stop').focus();

  await r.answer(answer());
  assert.equal(r.panel().querySelector('.tool-approval-explain-head > span').textContent, 'Jenny’s explanation');
  assert.deepEqual(Array.from(r.panel().querySelectorAll('dt'), (node) => node.textContent),
    ['What it does', 'What it affects', 'If you allow it']);
  assert.deepEqual(Array.from(r.panel().querySelectorAll('dd'), (node) => node.textContent), [TEXT.does, TEXT.affects, TEXT.if_allowed]);
  assert.equal(r.panel().querySelector('.tool-approval-explain-foot').textContent,
    `Read this request and the last few steps · glimmer on this PC${FOOT_END}`);
  assert.equal(r.doc.activeElement, r.control('hide'));
  assert.deepEqual(r.said, ['Jenny’s explanation is ready']);
  r.explain.decorate(r.row());
  assert.equal(r.root.querySelectorAll('.tool-approval-explain').length, 1, 'idempotent');
  assert.equal(r.said.length, 1);
});

test('the panel sits before the actions without a scope note, and the foot says where it ran', async () => {
  const variants = [
    [{ request_truncated: true }, `Read the first part of this request and the last few steps · glimmer on this PC${FOOT_END}`],
    [{ local: false, provider: 'OpenRouter' }, `Read this request and the last few steps · glimmer at OpenRouter${FOOT_END}`],
    [{ local: false, provider: 'OpenRouter', request_truncated: true },
      `Read the first part of this request and the last few steps · glimmer at OpenRouter${FOOT_END}`],
  ];
  for (const [extra, foot] of variants) {
    const r = rig([parkedCard('c1')]);
    r.press(r.link());
    await r.answer(answer(extra));
    assert.equal(r.bridge.explains[0].ref, 'p-c1', 'a parked card is asked for by its parked id');
    assert.equal(r.panel().nextElementSibling.className, 'tool-approval-actions');
    assert.equal(r.panel().querySelector('.tool-approval-explain-foot').textContent, foot);
  }
});

test('Hide closes it and the link reopens the same text with no second request', async () => {
  const r = rig([card('c1')]);
  r.press(r.link());
  await r.answer(answer());
  assert.equal(r.press(r.control('hide')), true);
  assert.equal(r.panel(), null);
  assert.equal(r.doc.activeElement, r.link());
  r.press(r.link());
  assert.equal(r.panel().querySelector('dd').textContent, TEXT.does);
  assert.equal(r.bridge.explains.length, 1);
  assert.equal(r.said.length, 1, 'reopening is not announced again');
});

test('focus stays where it is when the pressed control did not have it', async () => {
  const r = rig([card('c1')]);
  r.press(r.link(), { focus: false });
  assert.equal(r.doc.activeElement, r.doc.body);
  await r.answer(answer());
  assert.equal(r.doc.activeElement, r.doc.body);
});

test('Stop returns to resting at once and a late answer is ignored', async () => {
  const r = rig([card('c1')]);
  r.press(r.link());
  r.press(r.control('stop'));
  assert.equal(r.panel(), null);
  assert.equal(r.doc.activeElement, r.link());
  assert.deepEqual(r.bridge.cancels, ['a-c1']);
  await r.answer(answer(), 0);
  assert.equal(r.panel(), null);
  assert.deepEqual(r.said, []);
  r.press(r.link());
  assert.equal(r.bridge.explains.length, 2, 'the stopped answer was not kept');
  r.press(r.control('stop'));
  r.press(r.link());
  await r.answer({ ok: false, reason: 'generation_failed' }, 1);
  assert.equal(r.control('stop') !== null, true, 'the stale failure does not touch the newer request');
});

test('every other reason, a rejection and a missing method show Failed with Try again', async () => {
  const sentence = 'Jenny couldn’t write an explanation. The request is still waiting for you.';
  for (const reason of ['preempted', 'request_gone', 'generation_failed', 'something_new']) {
    const r = rig([card('c1')]);
    r.press(r.link());
    r.control('stop').focus();
    await r.answer({ ok: false, reason });
    assert.equal(r.panel().querySelector('.tool-approval-explain-head > span').textContent, sentence, reason);
    assert.equal(r.doc.activeElement, r.control('retry'));
    assert.equal(r.control('retry').textContent, 'Try again');
    assert.deepEqual(r.said, [sentence]);
    r.press(r.control('retry'));
    assert.equal(r.bridge.explains.length, 2);
    assert.equal(r.doc.activeElement, r.control('stop'));
  }
  const rejected = rig([card('c1')]);
  rejected.press(rejected.link());
  rejected.bridge.explains[0].reject(new Error('ipc'));
  await flush();
  assert.notEqual(rejected.control('retry'), null);
  const missing = rig([card('c1')], { bridge: {} });
  missing.press(missing.link());
  await flush();
  assert.notEqual(missing.control('retry'), null);
  const shapeless = rig([card('c1')]);
  shapeless.press(shapeless.link());
  await shapeless.answer({ ok: true });
  assert.notEqual(shapeless.control('retry'), null);
});

test('a cancelled answer goes back to resting', async () => {
  const r = rig([card('c1')]);
  r.press(r.link());
  r.control('stop').focus();
  await r.answer({ ok: false, reason: 'cancelled' });
  assert.equal(r.panel(), null);
  assert.equal(r.doc.activeElement, r.link());
  assert.deepEqual(r.said, []);
});

test('each greyed reason greys the link with its title and its words, and swallows the click', async () => {
  const cases = [
    ['model_busy', 'helper', 'A helper is using the model. Try again when it is done.', '(a helper is using the model)'],
    ['model_busy', 'chat', 'Another chat is using the model. Try again when it is done.', '(another chat is using the model)'],
    ['model_busy', undefined, 'Another chat is using the model. Try again when it is done.', '(another chat is using the model)'],
    ['model_not_loaded', undefined, 'This chat’s model isn’t loaded, so Jenny can’t explain this now.',
      '(This chat’s model isn’t loaded, so Jenny can’t explain this now)'],
    ['chat_locked', undefined, 'This chat is locked to this PC, so a cloud model can’t explain this.',
      '(This chat is locked to this PC, so a cloud model can’t explain this)'],
    ['force_local_blocked', undefined, 'Force local is on, so a cloud model can’t explain this.',
      '(Force local is on, so a cloud model can’t explain this)'],
    ['team_model_active', undefined, 'Jenny can’t use a team model to explain this.', '(Jenny can’t use a team model to explain this)'],
  ];
  for (const [reason, holder, title, words] of cases) {
    const r = rig([card('c1')]);
    r.press(r.link());
    r.control('stop').focus();
    await r.answer({ ok: false, reason, holder });
    assert.equal(r.panel(), null, reason);
    assert.equal(r.link().getAttribute('aria-disabled'), 'true');
    assert.equal(r.link().disabled, false, 'still focusable');
    assert.equal(r.link().getAttribute('title'), title);
    assert.equal(r.link().parentElement.textContent, `Explain this ${words}`);
    assert.equal(r.doc.activeElement, r.link());
    r.explain.decorate(r.row());
    assert.equal(r.link().parentElement.textContent, `Explain this ${words}`, 'idempotent');
    assert.equal(r.press(r.link()), true);
    assert.equal(r.bridge.explains.length, 1);
    assert.equal(r.timers.size, reason === 'model_busy' ? 1 : 0, 'only a busy model is asked about again');
  }
});

test('a busy model is asked about every 3 s, one question at a time, until it is free', async () => {
  const r = rig([card('c1'), card('c2')]);
  r.press(r.link(0));
  await r.answer({ ok: false, reason: 'model_busy', holder: 'helper' });
  r.press(r.link(1));
  await r.answer({ ok: false, reason: 'model_busy' });
  assert.equal(r.timers.size, 1, 'one chain for every greyed link');
  assert.equal(r.tick(), 3000);
  assert.equal(r.bridge.statuses.length, 1);
  assert.equal(r.timers.size, 0, 'nothing is scheduled while a question is out');
  r.bridge.statuses[0].resolve({ ok: false, reason: 'model_busy', holder: 'chat' });
  await flush();
  assert.equal(r.bridge.statuses.length, 2);
  r.bridge.statuses[1].resolve({ ok: true });
  await flush();
  assert.match(r.link(0).parentElement.textContent, /another chat/, 'the holder is brought up to date');
  assert.equal(r.link(1).hasAttribute('aria-disabled'), false);
  assert.equal(r.link(1).parentElement.textContent, 'Explain this');
  assert.equal(r.link(1).getAttribute('title'), 'Ask Jenny what this does, what it affects and what happens if you allow it');
  r.tick();
  r.bridge.statuses[2].resolve({ ok: true });
  await flush();
  assert.equal(r.link(0).hasAttribute('aria-disabled'), false);
  assert.equal(r.timers.size, 0, 'the poll ends when nothing is greyed');
  assert.equal(r.bridge.statuses.length, 3);
});

test('the poll stops when the card is gone or released', async () => {
  const gone = rig([card('c1')]);
  gone.press(gone.link());
  await gone.answer({ ok: false, reason: 'model_busy' });
  gone.row().remove();
  gone.tick();
  await flush();
  assert.equal(gone.bridge.statuses.length, 0);
  assert.equal(gone.timers.size, 0);

  const released = rig([card('c1')]);
  released.press(released.link());
  await released.answer({ ok: false, reason: 'model_busy' });
  released.explain.release([]);
  assert.equal(released.timers.size, 0);
  assert.deepEqual(released.bridge.cancels, [], 'nothing was being written');
});

test('two cards keep their own explanation; releasing one cancels only what it was writing', async () => {
  const r = rig([card('c1'), card('c2'), card('c3')]);
  r.press(r.link(0));
  r.press(r.link(1));
  r.press(r.link(2));
  await r.answer(answer({ explanation: { does: 'one', affects: 'a', if_allowed: 'b' } }), 0);
  await r.answer(answer({ explanation: { does: 'two', affects: 'a', if_allowed: 'b' } }), 1);
  assert.equal(r.panel(0).querySelector('dd').textContent, 'one');
  assert.equal(r.panel(1).querySelector('dd').textContent, 'two');
  r.explain.release(['a-c2']);
  assert.deepEqual(r.bridge.cancels, ['a-c3']);
  await r.answer(answer(), 2);
  assert.equal(r.said.length, 2, 'the released request says nothing');
  r.press(r.link(0));
  assert.equal(r.bridge.explains.length, 4, 'a released card starts afresh');
  assert.equal(r.panel(1).querySelector('dd').textContent, 'two');
});

test('at most 16 requests are held, and the oldest finished one goes first', async () => {
  const r = rig(Array.from({ length: 17 }, (_, index) => card(`c${index}`)));
  r.press(r.link(0));
  r.press(r.link(1));
  await r.answer(answer(), 1);
  for (let index = 2; index < 17; index += 1) r.press(r.link(index));
  assert.equal(r.panel(1), null, 'the finished one is dropped');
  assert.notEqual(r.panel(0), null, 'the older one still writing is kept');
  assert.deepEqual(r.bridge.cancels, []);
});

test('dispose cancels what is being written and forgets everything', async () => {
  const r = rig([card('c1')]);
  r.press(r.link());
  r.explain.dispose();
  assert.deepEqual(r.bridge.cancels, ['a-c1']);
  await r.answer(answer());
  assert.deepEqual(r.said, []);
});

test('HTML and Markdown in an answer are shown as literal text', async () => {
  const hostile = { does: '<img src=x onerror="alert(1)">', affects: '**bold** [link](http://example.test)', if_allowed: '<a href="#">go</a>' };
  const r = rig([card('c1')]);
  r.press(r.link());
  await r.answer(answer({ explanation: hostile, model: '<b>m</b>' }));
  assert.deepEqual(Array.from(r.panel().querySelectorAll('dd'), (node) => node.textContent), Object.values(hostile));
  assert.equal(r.panel().querySelectorAll('img, a, b, strong').length, 0);
  assert.match(r.panel().querySelector('.tool-approval-explain-foot').textContent, /<b>m<\/b> on this PC/);
});

test('a name in backticks is shown as code, and what is inside it stays plain text', async () => {
  const text = { does: 'Runs `npm run build` and `<img src=x>`.', affects: 'A lone ` stays.', if_allowed: '`dist` changes' };
  const r = rig([card('c1')]);
  r.press(r.link());
  await r.answer(answer({ explanation: text }));
  const rows = Array.from(r.panel().querySelectorAll('dd'));
  assert.deepEqual(rows.map((row) => row.textContent), ['Runs npm run build and <img src=x>.', text.affects, 'dist changes']);
  assert.deepEqual(Array.from(r.panel().querySelectorAll('dd *'), (node) => [node.tagName, node.textContent]),
    [['CODE', 'npm run build'], ['CODE', '<img src=x>'], ['CODE', 'dist']]);
});

// Through the pane's own bindings: the dock, the chat's parked row and the answer buttons.
function pane(t) {
  const dom = new JSDOM('<!doctype html><body><div class="chat-pane"><div class="chat-thread-stage"><div class="chat-thread-scroll"><div class="chat-timeline">'
    + '</div></div></div><div class="composer-wrap"><textarea></textarea></div></div></body>');
  const doc = dom.window.document;
  const timeline = doc.querySelector('.chat-timeline');
  const bridge = fakeBridge();
  const answered = [];
  const held = globalThis.window;
  globalThis.window = { jennyShell: { tools: {
    ...bridge,
    approve: (id) => { answered.push(['approve', id]); return Promise.resolve(true); },
    deny: (id) => { answered.push(['deny', id]); return Promise.resolve(true); },
  } } };
  const said = [];
  dom.window.jennyShell = globalThis.window.jennyShell;
  dom.window.rendererLiveAnnouncerInstance = { announce: (message) => said.push(message) };
  const { createApprovalCardBindings } = require('../renderer/chat/renderer-chat-approval-card-bindings');
  const bindings = createApprovalCardBindings({
    chatTimeline: timeline, doc, windowRef: dom.window, state: {}, getSessionId: () => 's1', appendClientLog() {},
    showComposerActionError() {}, renderAll() {}, refreshRecoveredSession: () => Promise.resolve(),
    resolveToolCallId: (button) => button.dataset.callId,
  });
  t.after(() => { bindings.dispose(); globalThis.window = held; });
  assert.equal(bindings.ensureDock(), true);
  const dock = doc.querySelector('[data-approval-dock]');
  timeline.addEventListener('click', (event) => bindings.handleApprovalClick(event));
  const press = (node) => { node.focus(); node.click(); };
  const docked = (id, extra) => card(id, { docked: true, ...extra });
  return { doc, timeline, dock, bridge, answered, said, bindings, press, docked, dom };
}

test('in the dock, the panel and its focus survive the card being drawn again, while writing and when done', async (t) => {
  const p = pane(t);
  p.timeline.innerHTML = p.docked('c1');
  await flush();
  p.press(p.dock.querySelector('[data-approval-explain]'));
  assert.equal(p.bridge.explains.length, 1);
  const redraw = async (extra) => {
    p.timeline.querySelector('.approval-gap-row').setAttribute('data-approval-docked-card',
      fragment(p.docked('c1', extra)).firstElementChild.getAttribute('data-approval-docked-card'));
    await flush();
  };
  let before = p.dock.querySelector('.approval-gap-row');
  await redraw({ reason: 'first' });
  assert.notEqual(p.dock.querySelector('.approval-gap-row'), before, 'the card was built again');
  assert.equal(p.doc.activeElement, p.dock.querySelector('[data-approval-explain-control="stop"]'));
  p.bridge.explains[0].resolve(answer());
  await flush();
  assert.equal(p.doc.activeElement, p.dock.querySelector('[data-approval-explain-control="hide"]'));
  before = p.dock.querySelector('.approval-gap-row');
  await redraw({ reason: 'second' });
  assert.notEqual(p.dock.querySelector('.approval-gap-row'), before);
  assert.equal(p.dock.querySelectorAll('.tool-approval-explain').length, 1);
  assert.equal(p.dock.querySelector('.tool-approval-explain dd').textContent, TEXT.does);
  assert.equal(p.doc.activeElement, p.dock.querySelector('[data-approval-explain-control="hide"]'));
  p.dock.querySelector('[data-approval-explain]').focus();
  await redraw({ reason: 'third' });
  assert.equal(p.doc.activeElement, p.dock.querySelector('[data-approval-explain]'));
  assert.equal(p.bridge.explains.length, 1);
  assert.deepEqual(p.said, ['Jenny’s explanation is ready']);

  p.timeline.innerHTML = '';
  await flush();
  p.timeline.innerHTML = p.docked('c1');
  await flush();
  assert.equal(p.dock.querySelector('.tool-approval-explain'), null, 'a card that left starts afresh');
});

test('Allow and Deny still answer while the explanation is open', async (t) => {
  for (const [selector, decision] of [['.tool-approve-btn', 'approve'], ['.tool-deny-btn', 'deny']]) {
    await t.test(decision, async (tt) => {
      const p = pane(tt);
      p.timeline.innerHTML = p.docked('c1');
      await flush();
      p.press(p.dock.querySelector('[data-approval-explain]'));
      p.dock.querySelector('.approval-gap-row').removeAttribute('data-approval-shown-at');
      p.press(p.dock.querySelector(selector));
      await flush();
      assert.deepEqual(p.answered, [[decision, 'c1']]);
    });
  }
});

test('a waiting card in the chat itself gets the panel, keeps it through a re-render and is not released by the dock', async (t) => {
  const p = pane(t);
  const row = () => p.timeline.querySelector('.approval-gap-row[data-call-id="c1"]');
  p.timeline.innerHTML = parkedCard('c1', { docked: true });
  await flush();
  p.press(row().querySelector('[data-approval-explain]'));
  assert.notEqual(row().querySelector('.tool-approval-explain'), null);
  p.timeline.insertAdjacentHTML('beforeend', p.docked('c2'));
  await flush();
  assert.deepEqual(p.bridge.cancels, [], 'the chat still shows the card');
  row().outerHTML = parkedCard('c1', { docked: true });
  await flush();
  assert.equal(row().querySelectorAll('.tool-approval-explain').length, 1, 'drawn again after the row was replaced');
  p.bridge.explains[0].resolve(answer());
  await flush();
  assert.equal(row().querySelector('.tool-approval-explain dd').textContent, TEXT.does);
  row().querySelector('.tool-approval-explain').remove();
  await flush();
  assert.equal(row().querySelectorAll('.tool-approval-explain').length, 1);
  p.bindings.dispose();
});
