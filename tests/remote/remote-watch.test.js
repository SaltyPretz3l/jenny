'use strict';

// new-test-file: renderer-remote-watch.js is a new lazy renderer module (row 229 C7/C8); this is its surface's test.
// The health popover's "Phones" row and the added-phone toast: a plain getState, then pushes; nothing under
// services/remote/ is touched from here, the bridge is a fake.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { validateEmptyRequest } = require('../../services/primary-chat-contract');
const { createRemoteWatch } = require('../../renderer/shell/renderer-remote-watch');
const markup = require('../../renderer/shell/renderer-health-pill-markup-utils');

const ID_A = 'rdev_AAAAAAAAAAAAAAAA';
const ID_B = 'rdev_BBBBBBBBBBBBBBBB';
const ID_C = 'rdev_CCCCCCCCCCCCCCCC';

function device(id, label, connected) {
  return { device_id: id, label, connected, last_seen: null };
}

function snap(devices, enabled = true) {
  return { loaded: true, secure_store_ready: true, enabled, phase: enabled ? 'running' : 'off', devices };
}

function setup({ state, getStateFails = false, noBridge = false, popoverHtml = '' } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="popover">' + popoverHtml + '</div></body>');
  const documentRef = dom.window.document;
  const calls = { getState: [], revoke: [], toasts: [], sections: [], closed: 0, unsubscribed: 0 };
  let push = null;
  const bridge = noBridge ? null : {
    getState: async (...args) => {
      calls.getState.push(args);
      if (getStateFails === 'throw') throw new Error('boom');
      if (getStateFails) return { ok: false, reason: 'disabled' };
      return { ok: true, state };
    },
    onState: (cb) => { push = cb; return () => { calls.unsubscribed += 1; push = null; }; },
    revokeDevice: async (payload) => { calls.revoke.push(payload); return { ok: true }; },
    setFullControl: async (payload) => { calls.full = payload; return { ok: true }; },
  };
  const watch = createRemoteWatch({
    bridge,
    primaryChat: { disarmFullAuto: async (request) => { calls.disarmed = validateEmptyRequest(request).ok; } },
    showToastMessage: (message, options) => { calls.toasts.push({ message, options }); return 'toast'; },
    openSettingsSection: (id) => { calls.sections.push(id); },
    documentRef,
    closePopover: () => { calls.closed += 1; },
  });
  return { watch, calls, documentRef, push: (value) => push && push(value), hasPush: () => push !== null, dom };
}

test('a missing bridge leaves the watcher inert and attaches nothing', async () => {
  const h = setup({ noBridge: true });
  await h.watch.start();
  assert.equal(h.watch.rowHtml(), '');
  assert.equal(h.watch.snapshot(), null);
  h.documentRef.body.insertAdjacentHTML('beforeend', '<a data-remote-manage>m</a>');
  h.documentRef.querySelector('[data-remote-manage]').click();
  assert.deepEqual(h.calls.sections, []);
  h.watch.stop();
});

test('a failed or throwing getState draws no row, and a later push still works', async () => {
  for (const mode of [true, 'throw']) {
    const h = setup({ getStateFails: mode });
    await h.watch.start();
    assert.equal(h.watch.rowHtml(), '');
    assert.equal(h.calls.getState.length, 1);
    assert.deepEqual(h.calls.getState[0], [], 'a plain getState, never { detail: true }');
    h.push(snap([device(ID_A, 'Pixel', true)]));
    assert.deepEqual(h.calls.toasts, [], 'the first snapshot seen never toasts');
    assert.match(h.watch.rowHtml(), /data-remote-phones/);
    h.push(snap([device(ID_A, 'Pixel', true), device(ID_B, 'iPhone', false)]));
    assert.equal(h.calls.toasts.length, 1);
    h.watch.stop();
  }
});

test('stop unsubscribes, removes the click listener and clears the live handle', async () => {
  const h = setup({ state: snap([]) });
  await h.watch.start();
  assert.equal(globalThis.rendererRemoteWatchLive, h.watch);
  assert.ok(h.hasPush());
  h.watch.stop();
  assert.equal(h.calls.unsubscribed, 1);
  assert.equal(globalThis.rendererRemoteWatchLive, undefined);
  h.documentRef.body.insertAdjacentHTML('beforeend', '<a data-remote-manage>m</a>');
  h.documentRef.querySelector('[data-remote-manage]').click();
  assert.deepEqual(h.calls.sections, []);
  h.watch.stop();
  assert.equal(h.calls.unsubscribed, 1, 'stop twice unsubscribes once');
});

test('the row is absent while off and reads None connected, one, or two phones when on', async () => {
  const off = setup({ state: snap([device(ID_A, 'Pixel', true)], false) });
  await off.watch.start();
  assert.equal(off.watch.rowHtml(), '');
  off.watch.stop();

  const none = setup({ state: snap([device(ID_A, 'Pixel', false)]) });
  await none.watch.start();
  const noneRow = new JSDOM('<body>' + none.watch.rowHtml() + '</body>').window.document;
  assert.equal(noneRow.querySelector('.workbench-health-popover-row-label').textContent, 'Phones');
  assert.equal(noneRow.querySelector('.workbench-health-popover-row-value').textContent.replace(/\s+/g, ' ').trim(), 'None connected Manage');
  none.watch.stop();

  const two = setup({ state: snap([device(ID_A, 'Pixel 9 · Chrome', true), device(ID_B, 'iPhone', true), device(ID_C, 'Old', false)]) });
  await two.watch.start();
  const twoRow = new JSDOM('<body>' + two.watch.rowHtml() + '</body>').window.document;
  assert.match(twoRow.querySelector('.workbench-health-popover-row-value').textContent, /^2 connected · Pixel 9 · Chrome/);
  const manage = twoRow.querySelector('[data-remote-manage]');
  assert.ok(manage && manage.classList.contains('workbench-health-popover-link'));
  assert.equal(manage.hasAttribute('data-health-pill-action'), false);
  assert.equal(twoRow.querySelector('.workbench-health-popover-row').hasAttribute('data-remote-phones'), true);
  two.watch.stop();

  const one = setup({ state: snap([device(ID_B, 'iPhone', true)]) });
  await one.watch.start();
  assert.match(new JSDOM('<body>' + one.watch.rowHtml() + '</body>').window.document.querySelector('.workbench-health-popover-row-value').textContent, /^1 connected · iPhone/);
  one.watch.stop();
});

test('a phone label is escaped, never markup', async () => {
  const evil = '<img src=x onerror=alert(1)>';
  const h = setup({ state: snap([device(ID_A, evil, true)]) });
  await h.watch.start();
  const html = h.watch.rowHtml();
  assert.equal(html.includes('<img'), false);
  const doc = new JSDOM('<body>' + html + '</body>').window.document;
  assert.equal(doc.querySelector('img'), null);
  assert.ok(doc.body.textContent.includes(evil));
  h.watch.stop();
});

test('a click on Manage opens Settings at remote and closes the popover first', async () => {
  const h = setup({ state: snap([]) });
  await h.watch.start();
  h.documentRef.getElementById('popover').innerHTML = h.watch.rowHtml();
  h.documentRef.querySelector('[data-remote-manage]').click();
  assert.deepEqual(h.calls.sections, ['remote']);
  assert.equal(h.calls.closed, 1);
  h.watch.stop();
});

test('a pushed change replaces the open row in place, and removes it when turned off', async () => {
  const seed = setup({ state: snap([device(ID_A, 'Pixel', false)]) });
  await seed.watch.start();
  const html = seed.watch.rowHtml();
  seed.watch.stop();

  const h = setup({ state: snap([device(ID_A, 'Pixel', false)]), popoverHtml: '<p id="before"></p>' + html + '<p id="after"></p>' });
  await h.watch.start();
  const popover = h.documentRef.getElementById('popover');
  assert.match(popover.textContent, /None connected/);
  h.push(snap([device(ID_A, 'Pixel', true)]));
  assert.equal(popover.querySelectorAll('[data-remote-phones]').length, 1);
  assert.match(popover.querySelector('[data-remote-phones]').textContent, /1 connected · Pixel/);
  assert.deepEqual(Array.from(popover.children).map((node) => node.id || 'row'), ['before', 'row', 'after'], 'same place');
  h.push(snap([device(ID_A, 'Pixel', true)], false));
  assert.equal(popover.querySelectorAll('[data-remote-phones]').length, 0);
  assert.equal(h.watch.rowHtml(), '');
  h.watch.stop();
});

test('a new device id toasts once; the first snapshot and a removal do not', async () => {
  const h = setup({ state: snap([device(ID_A, 'Pixel', true)]) });
  await h.watch.start();
  assert.deepEqual(h.calls.toasts, [], 'the first snapshot does not toast');
  h.push(snap([device(ID_A, 'Pixel', true), device(ID_B, '<b>iPhone</b>', false)]));
  assert.equal(h.calls.toasts.length, 1);
  const { message, options } = h.calls.toasts[0];
  assert.equal(message, '<b>iPhone</b> was added and can now use Jenny.');
  assert.equal(options.title, 'Remote Control');
  assert.equal(options.tone, 'success');
  assert.equal(options.dedupeKey, 'remote-paired-' + ID_B);
  assert.equal(options.actions.length, 1);
  assert.equal(options.actions[0].id, 'remote-remove-phone');
  assert.equal(options.actions[0].label, 'Remove it');
  h.push(snap([device(ID_A, 'Pixel', false), device(ID_B, '<b>iPhone</b>', true)]));
  h.push(snap([device(ID_B, '<b>iPhone</b>', true)]));
  assert.equal(h.calls.toasts.length, 1, 'a change or a removal does not toast');
  await options.actions[0].onClick();
  assert.deepEqual(h.calls.revoke, [{ device_id: ID_B }]);
  h.watch.stop();
});

test('the engine popover shows the Phones row only while a live watcher returns one', async () => {
  const state = { error: '', toneLabel: { tone: 'success', label: 'Ready', summary: '' } };
  const snapshot = { runtime: { engine: 'ollama', model: 'm', model_loaded: true, lifecycle: { available: true, state: 'ready' } } };
  const engine = { kind: 'loaded', name: 'm', idle: false, badge: { tone: 'success', text: 'Loaded' }, meta: '', hint: '', clock: '', actions: [], memory: null };
  const build = () => markup.buildPopoverRegions(state, snapshot, { engine });
  assert.equal(build().regions.facts || '', '', 'no watcher, no row');
  const h = setup({ state: snap([device(ID_A, 'Pixel', true)]) });
  await h.watch.start();
  const withRow = build().regions.facts;
  assert.match(withRow, /data-remote-phones/);
  assert.match(withRow, /1 connected · Pixel/);
  h.watch.stop();
  assert.equal(build().regions.facts || '', '');
});

test('turning Remote Control on does not announce phones that were already paired', async () => {
  // While it is off and idle, main answers a stub with no device list.
  const h = setup({ state: { phase: 'off', enabled: false, loaded: false } });
  await h.watch.start();
  h.push(snap([device(ID_A, 'Pixel', false), device(ID_B, 'iPhone', false)]));
  assert.deepEqual(h.calls.toasts, [], 'the first real device list is the baseline');
  // A secure store that is not ready lists nothing; the list coming back is not two new phones.
  h.push({ ...snap([]), secure_store_ready: false });
  h.push(snap([device(ID_A, 'Pixel', false), device(ID_B, 'iPhone', false)]));
  assert.deepEqual(h.calls.toasts, []);
  h.watch.stop();
});

test('Full Auto turned on from a phone raises one toast that can end it; old log lines raise none', async () => {
  const entry = (at, action = 'full_auto_arm') => ({ at, action, device_id: ID_A, label: 'Pixel' });
  const withLog = (log) => ({ ...snap([device(ID_A, 'Pixel', true)]), full_control: { log } });
  const { watch, calls, push } = setup({ state: withLog([entry(5)]) });
  await watch.start();
  push(withLog([entry(6, 'check_passed'), entry(5)]));
  assert.equal(calls.toasts.length, 0);
  push(withLog([entry(9), entry(6, 'check_passed'), entry(5)]));
  push(withLog([entry(9), entry(6, 'check_passed'), entry(5)]));
  assert.equal(calls.toasts.length, 1);
  assert.match(calls.toasts[0].message, /Pixel turned on Full Auto/);
  await calls.toasts[0].options.actions[0].onClick();
  assert.equal(calls.disarmed, true, 'a request the PC accepts');
  push(withLog([{ ...entry(12, 'terminal_open'), device_id: ID_B, label: 'iPhone' }, entry(11, 'terminal_open'), entry(9)]));
  assert.deepEqual(calls.toasts.slice(1).map((toast) => toast.message), ['iPhone opened a terminal on this PC.', 'Pixel opened a terminal on this PC.']);
  await calls.toasts[1].options.actions[0].onClick();
  assert.deepEqual(calls.full, { device_id: ID_B, step: 'end_terminal' });
  push(withLog([entry(20, 'pc_tools'), entry(12, 'terminal_open')])); // JB-555
  assert.equal(calls.toasts.at(-1).message, 'Pixel let Jenny use the browser or this PC.');
  await calls.toasts.at(-1).options.actions[0].onClick();
  assert.deepEqual(calls.full, { device_id: ID_A, step: 'end_pc_tools' });
  watch.stop();
});
