'use strict';

// The Force local hold for Remote Control (row 229 R0.3).

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRemoteForceLocal, forceLocalOn } = require('../../services/remote/remote-force-local');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(initial = 'disabled') {
  const state = { mode: initial, log: [], gate: null, errors: [] };
  const controller = createRemoteForceLocal({
    readMode: () => state.mode,
    hold: async () => {
      state.log.push('hold:start');
      if (state.gate) await state.gate.promise;
      state.log.push('hold:end');
    },
    release: async () => {
      state.log.push('release:start');
      if (state.failRelease) throw new Error('boom');
      state.log.push('release:end');
    },
    onError: (phase) => state.errors.push(phase),
  });
  return { state, controller };
}

test('Force local is on unless the mode reads exactly disabled', () => {
  assert.equal(forceLocalOn(() => 'disabled'), false);
  for (const mode of ['force_local', 'enabled', '', undefined, null]) {
    assert.equal(forceLocalOn(() => mode), true, String(mode));
  }
  assert.equal(forceLocalOn(() => { throw new Error('unreadable'); }), true);
  assert.equal(forceLocalOn(undefined), true);
});

test('nothing runs until a change: an off start does not release, an on start does not hold', async () => {
  const off = setup('disabled');
  assert.equal(off.controller.held(), false);
  await off.controller.changed();
  assert.deepEqual(off.state.log, []);

  const on = setup('force_local');
  assert.equal(on.controller.held(), true);
  await on.controller.changed();
  assert.deepEqual(on.state.log, []);
  on.state.mode = 'disabled';
  await on.controller.changed();
  assert.deepEqual(on.state.log, ['release:start', 'release:end']);
});

test('admission is denied synchronously, before the hold has finished closing things', async () => {
  const { state, controller } = setup();
  state.gate = deferred();
  state.mode = 'force_local';
  const settling = controller.changed();
  assert.equal(controller.held(), true);
  assert.deepEqual(state.log, ['hold:start']);
  state.gate.resolve();
  await settling;
  assert.deepEqual(state.log, ['hold:start', 'hold:end']);
});

test('held() answers from the live mode even when nobody announced the change', () => {
  const { state, controller } = setup();
  state.mode = 'force_local';
  assert.equal(controller.held(), true);
});

test('changes during a hold are serialized and only the latest state is applied', async () => {
  const { state, controller } = setup();
  state.gate = deferred();
  state.mode = 'force_local';
  const first = controller.changed();
  // Off, on, off again while the hold is still closing sockets.
  state.mode = 'disabled';
  controller.changed();
  state.mode = 'force_local';
  controller.changed();
  state.mode = 'disabled';
  const last = controller.changed();
  assert.equal(first, last, 'one settle loop serves every change');
  state.gate.resolve();
  await controller.idle();
  assert.deepEqual(state.log, ['hold:start', 'hold:end', 'release:start', 'release:end']);
  assert.equal(controller.held(), false);
});

test('a failed release is reported and leaves Remote Control stopped, not half started', async () => {
  const { state, controller } = setup('force_local');
  state.failRelease = true;
  state.mode = 'disabled';
  await controller.changed();
  assert.deepEqual(state.errors, ['release']);
  assert.deepEqual(state.log, ['release:start']);
  // The next real change still works.
  state.failRelease = false;
  state.mode = 'force_local';
  await controller.changed();
  state.mode = 'disabled';
  await controller.changed();
  assert.deepEqual(state.log, ['release:start', 'hold:start', 'hold:end', 'release:start', 'release:end']);
});

test('after dispose the controller stays held and never releases', async () => {
  const { state, controller } = setup('force_local');
  controller.dispose();
  state.mode = 'disabled';
  await controller.changed();
  assert.equal(controller.held(), true);
  assert.deepEqual(state.log, []);
});
