'use strict';

// new-test-file: action-cues.js is a new surface (row 227), and the page-actions test file is at its line cap.
const test = require('node:test');
const assert = require('node:assert/strict');

const { DEFAULT_CUE_LABELS, createCueDirector, createStepCues } = require('../services/browser-use/action-cues');
const { CUE_LABEL_KEYS } = require('../services/browser-use/service-support');
const { harness } = require('./helpers/browser-use-page-actions-harness');

const MOVE = Object.freeze({ status: 'ok', x: 50, y: 60, glideMs: 150 });
const viewOf = (overrides = {}) => () => ({ on: true, motion: true, labels: DEFAULT_CUE_LABELS, ...overrides });

// Real step cues over the harness's own reader, so cue calls land in the same ordered log as the action.
function cued({ view = viewOf(), replies = {}, ...rest } = {}) {
  const cursor = { last: null };
  const h = harness({ ...rest, replies: { cueMove: MOVE, cueAction: { status: 'ok' }, ...replies }, cues: (reader) => createStepCues({ reader, view, cursor }) });
  const order = () => h.log.filter((entry) => entry.who !== 'settler').map((entry) => (entry.who === 'reader' ? entry.name : `${entry.who}.${entry.name}`));
  return { ...h, cursor, order };
}

test('the cue words the renderer may send are the ones the overlay knows', () => {
  assert.deepEqual(Object.keys(DEFAULT_CUE_LABELS).sort(), [...CUE_LABEL_KEYS].sort());
});

test('a click glides to the target, then verifies with the cue, then presses', async () => {
  const h = cued();
  const result = await h.actions.click({ ref: 'r12' });
  assert.equal(result.ok, true);
  const order = h.order();
  const at = (name) => order.indexOf(name);
  assert.ok(at('probe') < at('gate.beforeClick'));
  assert.ok(at('gate.beforeClick') < at('cueMove'));
  assert.ok(at('cueMove') < at('verify'));
  assert.ok(at('verify') < at('wc.sendInputEvent'));
  const [move] = h.calls('cueMove');
  assert.deepEqual(move.args, { ref: 'r12', from: { x: 10, y: 10 }, label: 'Clicking', tone: 'cyan', ring: true, reducedMotion: false });
  assert.deepEqual(h.calls('verify')[0].args.cue, { label: 'Clicking', tone: 'cyan', reducedMotion: false });
  assert.deepEqual(h.cursor.last, { x: 100, y: 201 }, 'the cursor is remembered where the press went');
});

test('a Stop in the middle of the glide cancels before any native click', async () => {
  const controller = new AbortController();
  const h = cued({ replies: { cueMove: async () => { setTimeout(() => controller.abort(), 20); return { ...MOVE, glideMs: 240 }; } } });
  const result = await h.actions.click({ ref: 'r12' }, { signal: controller.signal });
  assert.equal(result.status, 'cancelled');
  assert.equal(h.calls('verify').length, 0);
  assert.equal(h.log.filter((entry) => entry.name === 'sendInputEvent').length, 0);
});

test('a hidden panel, cues off and reduced motion add no wait; only reduced motion still draws', async () => {
  for (const view of [viewOf({ on: false, motion: false }), viewOf({ motion: false })]) {
    const h = cued({ view, replies: { cueMove: { ...MOVE, glideMs: 5000 } } });
    const started = Date.now();
    await h.actions.click({ ref: 'r12' });
    assert.ok(Date.now() - started < 1000, 'no glide wait');
    const drawn = view().on;
    assert.equal(h.calls('cueMove').length, drawn ? 1 : 0);
    assert.equal(Object.hasOwn(h.calls('verify')[0].args, 'cue'), drawn);
    if (drawn) assert.equal(h.calls('cueMove')[0].args.reducedMotion, true);
  }
});

test('with cues off the reader sees exactly the old arguments', async () => {
  const h = cued({ view: viewOf({ on: false, motion: false }) });
  await h.actions.scroll({ direction: 'down' });
  await h.actions.type({ ref: 'r12', text: 'hi', submit: true });
  await h.actions.read({});
  assert.deepEqual(h.calls('scroll')[0].args, { direction: 'down' });
  assert.equal(Object.hasOwn(h.calls('focusForTyping')[0].args, 'cue'), false);
  assert.equal(h.calls('cueAction').length, 0);
  assert.equal(h.calls('cueMove').length, 0);
});

test('scroll is smooth with a direction pill when motion is allowed, instant but labelled under reduced motion', async () => {
  const h = cued();
  await h.actions.scroll({ direction: 'up' });
  assert.deepEqual(h.calls('scroll')[0].args, { direction: 'up', smooth: true, cue: { label: '↑ Scrolling up', direction: 'up', reducedMotion: false } });
  const reduced = cued({ view: viewOf({ motion: false }) });
  await reduced.actions.scroll({ direction: 'down' });
  assert.equal(reduced.calls('scroll')[0].args.smooth, false);
});

test('typing never puts the typed text in a cue, and Enter shows a keycap', async () => {
  const h = cued();
  await h.actions.type({ ref: 'r12', text: 'secret words', submit: true });
  const cueCalls = h.readerCalls.filter((entry) => entry.op.startsWith('cue') || entry.args?.cue);
  assert.ok(cueCalls.length >= 2);
  assert.equal(JSON.stringify(cueCalls).includes('secret words'), false);
  assert.deepEqual(h.calls('cueAction').map((entry) => entry.args), [{ kind: 'keycap', reducedMotion: false, key: 'Enter' }]);
});

test('read, find, press, navigate, screenshot and wait each fire their cue', async () => {
  const h = cued({ replies: { find: { matches: [{ ref: 'r3' }, { ref: '' }, { ref: 'r4' }], total: 3 } } });
  await h.actions.read({});
  await h.actions.find({ query: 'pay' });
  await h.actions.press({ key: 'Escape' });
  await h.actions.navigate({ url: 'https://shop.example/cart?token=abc' });
  await h.actions.screenshot({});
  const kinds = h.calls('cueAction').map((entry) => entry.args);
  assert.deepEqual(kinds.find((args) => args.kind === 'scan'), { kind: 'scan', reducedMotion: false, label: 'Reading' });
  assert.deepEqual(kinds.find((args) => args.kind === 'findMatches').refs, ['r3', 'r4']);
  assert.equal(kinds.find((args) => args.kind === 'keycap').key, 'Escape');
  assert.equal(kinds.find((args) => args.kind === 'opening').label, 'Opening shop.example…', 'the host only, never the path or query');
  const opened = kinds.findIndex((args) => args.kind === 'opening');
  assert.ok(kinds.findIndex((args) => args.kind === 'openingEnd') > opened, 'row 227: the Opening pill is cleared once the load settles');
  // The viewfinder comes after the mask is off, so it is never in the picture.
  const order = h.order();
  const unmask = order.lastIndexOf('secretMask');
  assert.ok(order.lastIndexOf('cueAction') > unmask);
  assert.equal(kinds.at(-1).kind, 'shutter');
});

test('the approval spotlight pins amber on the target, or names the site for a navigate', async () => {
  const calls = [];
  const reader = { call: async (op, args) => { calls.push({ op, args }); return MOVE; } };
  const cursor = { last: null };
  const step = createStepCues({ reader, view: viewOf(), cursor });
  step.noteTarget({ ref: 'r7', rect: { centerX: 30, centerY: 40 } });
  step.asking(true);
  step.asking(false);
  const plain = createStepCues({ reader, view: viewOf(), cursor: { last: null } });
  plain.asking(true, 'bank.example');
  await new Promise(setImmediate);
  assert.deepEqual(calls.map((entry) => [entry.op, entry.args.tone || entry.args.kind]), [['cueMove', 'amber'], ['cueAction', 'askEnd'], ['cueAction', 'askPage']]);
  assert.equal(calls[0].args.label, 'Waiting for approval');
  assert.deepEqual(calls[0].args.from, { x: 30, y: 40 });
  assert.equal(calls[2].args.label, 'Waiting for approval · bank.example');
});

test('a cue the page cannot draw never fails the step', async () => {
  const h = cued({ replies: { cueMove: new Error('pdf viewer'), cueAction: new Error('gone') } });
  assert.equal((await h.actions.click({ ref: 'r12' })).ok, true);
  assert.equal((await h.actions.read({})).ok, true);
});

// ---- the director ----

function director({ enabled = true, turn = 't1', persisted = [] } = {}) {
  const sent = [];
  const timers = [];
  const state = { enabled, turn };
  const entry = { sessionId: 's1', panelBounds: { x: 0, y: 0, width: 10, height: 10 }, mode: 'model', current: null, turnKey: 't1' };
  const cues = createCueDirector({
    getEnabled: () => state.enabled,
    persistEnabled: (on) => { persisted.push(on); state.enabled = on; },
    runningTurn: () => state.turn,
    readerFor: () => ({ call: async (op, args) => { sent.push({ op, args }); return { status: 'ok' }; } }),
    isCurrent: (candidate) => candidate === entry,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
  });
  const fireTimers = () => timers.splice(0).forEach((timer) => timer.fn?.());
  return { cues, entry, sent, timers, state, fireTimers, persisted };
}

test('after a step the cursor parks, and fades once the turn that drove the page ends', async () => {
  const d = director();
  const step = d.cues.forStep(d.entry, { call: async () => MOVE });
  step.noteTarget({ ref: 'r1', rect: { centerX: 5, centerY: 6 } });
  d.cues.afterStep(d.entry);
  await new Promise(setImmediate);
  assert.deepEqual(d.sent, [{ op: 'cueIdle', args: { label: 'Jenny', at: { x: 5, y: 6 }, reducedMotion: false } }]);
  d.fireTimers();
  assert.equal(d.sent.length, 1, 'still the same turn: nothing changes');
  d.state.turn = '';
  d.fireTimers();
  await new Promise(setImmediate);
  assert.deepEqual(d.sent.at(-1), { op: 'cueClear', args: { immediate: false } });
  assert.equal(d.timers.length, 0, 'the watch stops once cleared');
});

test('a clear costs nothing when nothing was drawn, and a hidden panel parks nothing', async () => {
  const d = director();
  d.cues.clear(d.entry, true);
  d.entry.panelBounds = null;
  d.cues.afterStep(d.entry);
  await new Promise(setImmediate);
  assert.deepEqual(d.sent, []);
  assert.equal(d.timers.length, 0);
});

test('the user taking the page clears at once; a crash forgets the cursor', async () => {
  const d = director();
  d.cues.afterStep(d.entry);
  d.cues.clear(d.entry, true);
  await new Promise(setImmediate);
  assert.deepEqual(d.sent.at(-1), { op: 'cueClear', args: { immediate: true } });
  d.entry.cue.last = { x: 1, y: 2 };
  d.cues.forget(d.entry);
  assert.equal(d.entry.cue.last, null);
});

test('the switch persists, a user-held page draws nothing, and the renderer words replace the defaults', () => {
  const d = director();
  assert.equal(d.cues.setEnabled(false), false);
  assert.deepEqual(d.persisted, [false]);
  assert.equal(d.cues.enabled(), false);
  d.cues.setEnabled(true);
  d.entry.mode = 'user';
  const calls = [];
  d.cues.forStep(d.entry, { call: async (op) => { calls.push(op); } }).fire('scan', { labelKey: 'reading' });
  assert.deepEqual(calls, []);
  d.entry.mode = 'model';
  d.cues.configure({ reducedMotion: true, cueLabels: { ...DEFAULT_CUE_LABELS, reading: 'Lecture' } });
  const seen = [];
  d.cues.forStep(d.entry, { call: async (op, args) => { seen.push(args); } }).fire('scan', { labelKey: 'reading' });
  return new Promise(setImmediate).then(() => assert.deepEqual(seen, [{ kind: 'scan', reducedMotion: true, label: 'Lecture' }]));
});

test('a director with no settings store keeps the switch in memory', () => {
  const cues = createCueDirector({ runningTurn: () => '', readerFor: () => ({ call: async () => null }), isCurrent: () => true });
  assert.equal(cues.enabled(), true);
  cues.setEnabled(false);
  assert.equal(cues.enabled(), false);
});

test('a switch the settings store fails to save still holds for this run', () => {
  const cues = createCueDirector({
    getEnabled: () => true, persistEnabled: () => { throw new Error('disk full'); },
    runningTurn: () => '', readerFor: () => ({ call: async () => null }), isCurrent: () => true,
  });
  cues.setEnabled(false);
  assert.equal(cues.enabled(), false);
});

test('a spotlight drawn before the panel hid still comes down, and a hidden-at-end cursor still fades with the turn', async () => {
  const calls = [];
  const state = { on: true };
  const step = createStepCues({ reader: { call: async (op, args) => { calls.push([op, args.kind]); return MOVE; } }, view: () => ({ ...viewOf()(), on: state.on }), cursor: { last: null } });
  step.asking(true, 'bank.example');
  state.on = false;
  step.asking(false);
  await new Promise(setImmediate);
  assert.deepEqual(calls, [['cueAction', 'askPage'], ['cueAction', 'askEnd']]);
  const d = director();
  d.cues.afterStep(d.entry);
  d.cues.forStep(d.entry, { call: async () => MOVE });
  d.entry.panelBounds = null;
  d.cues.afterStep(d.entry);
  d.state.turn = '';
  d.fireTimers();
  await new Promise(setImmediate);
  assert.deepEqual(d.sent.at(-1), { op: 'cueClear', args: { immediate: false } });
});
