'use strict';

// new-test-file: the first-run sheet's memory choice (row 261); renderer-setup-first-run-sheet.test.js is at the line cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createScene } = require('../renderer/features/setup-scenes/scene-first-run-sheet');

const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

function mount(t, { variant = 'first', initial, save = async () => ({ ok: true }), commit = async () => {} } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const root = dom.window.document.getElementById('root');
  const order = [];
  const scene = createScene({
    variant,
    state: {},
    shellState: { offline: { mode: 'disabled' } },
    documentRef: dom.window.document,
    appendClientLog() {},
    routeFactories: {
      ollama: () => ({
        id: 'ollama', title: () => 'Ollama', description: () => '', mount() {}, dispose() {}, presence: () => 'ready',
        view: () => ({ glyph: 'success', badgeHtml: '', detailHtml: '', ready: true, startTarget: 'm', reason: '', unavailableReason: '' }),
        handleAction: () => false, handleInput() {}, commit,
      }),
    },
    getEngineState: () => 'running',
    initialMemoryEnabled: initial,
    saveMemoryPreference: async (enabled) => { order.push(`memory:${enabled}`); return save(enabled); },
    openMemory: () => order.push('review'),
    saveAcceptance: async () => { order.push('accept'); },
    finish: async ({ started }) => { order.push(`finish:${started}`); },
    closeModal: () => order.push('close'),
  });
  scene.mount(root);
  t.after(() => { scene.dispose(); dom.window.close(); });
  return {
    order,
    root,
    box: () => root.querySelector('#firstRunMemoryToggle'),
    pick(checked) {
      this.box().checked = checked;
      this.box().dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    },
    async press(id) { root.querySelector(`[data-step-modal-action="${id}"]`).click(); await settle(); },
  };
}

test('memory starts on, and turning it off is saved before the first chat starts', async (t) => {
  const h = mount(t);
  assert.equal(h.box().checked, true);
  h.pick(false);
  await h.press('acceptStart');
  assert.deepEqual(h.order, ['accept', 'memory:false', 'finish:true']);
});

test('Tab goes from the routes, where focus starts, to the choices and then the footer', (t) => {
  const h = mount(t);
  const all = [...h.root.querySelectorAll('li[data-route], #firstRunMemoryToggle, [data-step-modal-action="acceptStart"]')];
  const at = (selector) => all.findIndex((el) => el.matches(selector));
  assert.ok(at('li[data-route]') < at('#firstRunMemoryToggle') && at('#firstRunMemoryToggle') < at('[data-step-modal-action]'));
});

test('setup opened again before it was finished shows the saved choice', (t) => {
  assert.equal(mount(t, { initial: false }).box().checked, false);
});

test('Review memory saves a choice made on the sheet before it leaves, and accepts nothing', async (t) => {
  const h = mount(t);
  h.pick(false);
  h.root.querySelector('[data-action="reviewMemory"]').click();
  await settle();
  assert.deepEqual(h.order, ['memory:false', 'review']);
  const untouched = mount(t);
  untouched.root.querySelector('[data-action="reviewMemory"]').click();
  await settle();
  assert.deepEqual(untouched.order, ['review'], 'nothing to save when nothing was changed');
});

test('a choice that does not save stops setup from finishing, and trying again saves it', async (t) => {
  let fail = true;
  const h = mount(t, { save: async () => (fail ? { ok: false } : { ok: true }) });
  h.pick(false);
  await h.press('acceptLater');
  assert.deepEqual(h.order, ['accept', 'memory:false'], 'not finished while the opt-out is unsaved');
  assert.equal(h.box().checked, false);
  fail = false;
  await h.press('acceptLater');
  assert.deepEqual(h.order.slice(2), ['memory:false', 'finish:false']);
});

test('changing the choice after a later step failed saves the new choice', async (t) => {
  let fail = true;
  const h = mount(t, { commit: async () => { if (fail) throw new Error('no'); } });
  h.pick(false);
  await h.press('acceptStart');
  h.pick(true);
  fail = false;
  await h.press('acceptStart');
  assert.deepEqual(h.order, ['accept', 'memory:false', 'memory:true', 'finish:true']);
});
