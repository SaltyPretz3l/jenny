'use strict';

// new-test-file: the first-run sheet scene is a new surface (row 191, slice C4); its routes are stubs.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createScene } = require('../renderer/features/setup-scenes/scene-first-run-sheet');
const { DISCLOSURE_VERSION } = require('../shared/setup-disclosure');

const TITLES = {
  ollama: ['Ollama on this computer', 'The usual choice. Jenny finds it and its models for you.'],
  builtin: ['Jenny\'s built-in engine', 'Jenny runs one model file herself. Nothing else to install.'],
  server: ['A server on your network', 'Point Jenny at a model server on this computer or your home network.'],
};

function settle() {
  return new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
}

// A stub that follows the route contract. `state` is what the test flips; `calls` is what the sheet did.
function makeRoute(id, init = {}) {
  const state = {
    presence: 'absent', glyph: 'pending', badgeHtml: '', detailHtml: '', ready: false, startTarget: '',
    reason: 'Reason for ' + id, unavailableReason: 'No ' + id + ' here.', commitError: null,
    ...init,
  };
  const calls = { actions: [], inputs: [], commits: 0, mounts: 0, disposes: 0, created: 0, onChange: null, deps: null };
  const factory = {
    createRoute(deps) {
      calls.created += 1;
      calls.deps = deps;
      calls.onChange = deps.onChange;
      return {
        id,
        title: () => TITLES[id][0],
        description: () => TITLES[id][1],
        mount() { calls.mounts += 1; },
        dispose() { calls.disposes += 1; },
        presence: () => state.presence,
        view: () => ({
          glyph: state.glyph, badgeHtml: state.badgeHtml, detailHtml: state.detailHtml, ready: state.ready,
          startTarget: state.startTarget, reason: state.reason, unavailableReason: state.unavailableReason,
        }),
        handleAction(actionId) { calls.actions.push(actionId); return actionId.indexOf(id + '.') === 0; },
        handleInput(event) { calls.inputs.push(event.type + ':' + (event.target && event.target.id || '')); },
        async commit() {
          calls.commits += 1;
          calls.order && calls.order.push('commit');
          if (state.commitError) throw new Error(state.commitError);
        },
      };
    },
  };
  return { state, calls, factory, change() { calls.onChange(); } };
}

function makeHarness(options = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const { document } = dom.window;
  const order = [];
  const logs = [];
  const stubs = options.routes || {
    ollama: makeRoute('ollama', { presence: 'ready', glyph: 'success', ready: true, startTarget: 'qwen3:8b' }),
    builtin: makeRoute('builtin'),
    server: makeRoute('server'),
  };
  Object.values(stubs).forEach((stub) => { stub.calls.order = order; });
  const routeFactories = {};
  Object.keys(stubs).forEach((id) => { routeFactories[id] = stubs[id].factory.createRoute; });
  const flags = { engine: options.engine || 'running', saveError: options.saveError || null, finishError: options.finishError || null };
  const deps = {
    variant: options.variant || 'first',
    openRoute: options.openRoute,
    state: {},
    shellState: { offline: { mode: options.localOnly ? 'local_only' : 'disabled' } },
    documentRef: document,
    appendClientLog(level, event, payload) { logs.push({ level, event, payload }); },
    routeFactories,
    getEngineState: () => flags.engine,
    async saveAcceptance() {
      order.push('save');
      if (flags.saveError) throw new Error(flags.saveError);
    },
    async finish(result) {
      order.push('finish:' + result.started);
      if (flags.finishError) throw new Error(flags.finishError);
    },
    closeModal() { order.push('close'); },
    onEngineRetry() { order.push('engineRetry'); },
    copyDetails() { order.push('copyDetails'); },
    openDiagnostics() { order.push('openDiagnostics'); },
    ...(options.deps || {}),
  };
  const root = document.getElementById('root');
  const scene = createScene(deps);
  scene.mount(root);
  return {
    scene, root, document, dom, order, logs, stubs, flags, deps,
    text: () => root.textContent.replace(/\s+/g, ' '),
    row: (id) => root.querySelector('li[data-route="' + id + '"]'),
    openId: () => {
      const open = root.querySelector('li[data-route][aria-checked="true"]');
      return open ? open.getAttribute('data-route') : '';
    },
    button: (id) => root.querySelector('[data-step-modal-action="' + id + '"]'),
    reason: () => root.querySelector('.first-run-reason').textContent,
    close() { scene.dispose(); dom.window.close(); },
  };
}

test('first variant shows the title, the three points, the cloud line and both buttons', async (t) => {
  const h = makeHarness({
    routes: {
      ollama: makeRoute('ollama', { presence: 'present', glyph: 'pending', reason: 'Download a model to start.' }),
      builtin: makeRoute('builtin'),
      server: makeRoute('server'),
    },
  });
  t.after(() => h.close());
  const text = h.text();
  assert.match(text, /Welcome to Jenny/);
  assert.match(text, /How Jenny works/);
  assert.match(text, /Where replies come from/);
  assert.match(text, /It runs on this computer\. Models and chats stay on your machine unless you add a cloud provider\. No account is needed\./);
  assert.match(text, /You choose what Jenny can access\. Auto mode lets tools run without asking each time; you can pause it whenever you like\./);
  assert.match(text, /Not every change can be undone\. Revert and backups help, but full access can still cause harm\. Keep an eye on small models\./);
  assert.match(text, /Cloud providers are optional and can be added later in Settings\./);
  assert.equal(h.root.querySelectorAll('.first-run-points .setup-hub-glyph--success').length, 3);
  assert.equal(h.root.querySelector('section').getAttribute('aria-modal'), 'true');
  assert.ok(h.root.querySelector('section').classList.contains('first-run-sheet'));
  assert.equal(h.root.querySelector('.inv-step-modal-eyebrow').textContent, 'Jenny');
  assert.equal(h.button('acceptLater').textContent, 'Accept, set up later');
  assert.equal(h.button('acceptStart').textContent, 'Accept and start chatting');
  assert.equal(h.button('acceptLater').disabled, false);
  assert.equal(h.button('acceptStart').disabled, true, 'off while the open route cannot start a chat');
  assert.equal(h.reason(), 'Download a model to start.');
  for (const forbidden of ['close', 'cancel', 'skip']) assert.equal(h.button(forbidden), null);
  assert.equal(h.root.querySelector('input[type="text"]'), null, 'no name field (D9 A)');

  const ollama = h.stubs.ollama;
  ollama.state.presence = 'ready';
  ollama.state.glyph = 'success';
  ollama.state.ready = true;
  ollama.state.startTarget = 'qwen3:8b';
  ollama.change();
  assert.equal(h.button('acceptStart').disabled, false);
  assert.equal(h.reason(), 'Starts a chat with qwen3:8b.');
  assert.ok(h.row('ollama').querySelector('.setup-hub-glyph--success'));
});

test('the row that opens first follows the spec order and a clicked row stays open', async (t) => {
  const open = (routes, extra = {}) => {
    const h = makeHarness({ routes, ...extra });
    t.after(() => h.close());
    return h;
  };
  const trio = (o = {}, b = {}, s = {}) => ({ ollama: makeRoute('ollama', o), builtin: makeRoute('builtin', b), server: makeRoute('server', s) });

  assert.equal(open(trio({ presence: 'ready', ready: true }, { presence: 'ready', ready: true })).openId(), 'ollama', 'first ready row in order');
  assert.equal(open(trio({ presence: 'absent' }, { presence: 'ready', ready: true })).openId(), 'builtin', 'a ready row beats the defaults');
  assert.equal(open(trio({ presence: 'absent' }, { presence: 'absent' }, { presence: 'ready', ready: true })).openId(), 'server');
  assert.equal(open(trio({ presence: 'present' }, { presence: 'absent' })).openId(), 'ollama', 'Ollama on this computer in any state');
  assert.equal(open(trio({ presence: 'unknown' })).openId(), 'ollama', 'still checking counts as Ollama');
  assert.equal(open(trio({ presence: 'absent' }, { presence: 'absent' })).openId(), 'builtin', 'no Ollama: the built-in engine (D6 A)');
  assert.equal(open(trio({ presence: 'absent' }, { presence: 'absent' }), { localOnly: true }).openId(), 'ollama', 'Local only keeps Ollama');
  assert.equal(open(trio({ presence: 'absent' }, { presence: 'absent' }), { openRoute: 'server' }).openId(), 'server', 'the controller asked for one');

  const noEngine = open(trio({ presence: 'absent' }, { presence: 'unavailable' }));
  assert.equal(noEngine.openId(), 'ollama', 'an unavailable built-in engine falls back to Ollama');
  const greyed = noEngine.row('builtin');
  assert.equal(greyed.getAttribute('aria-disabled'), 'true');
  assert.match(greyed.textContent, /Not available/);
  assert.match(greyed.textContent, /No builtin here\./, 'its unavailable reason replaces the description');
  assert.doesNotMatch(greyed.textContent, /Jenny runs one model file herself/);
  greyed.click();
  assert.equal(noEngine.openId(), 'ollama', 'a click does not open it');
  greyed.dispatchEvent(new noEngine.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(noEngine.openId(), 'ollama', 'nor does the keyboard');

  const picked = open(trio({ presence: 'absent' }, { presence: 'absent' }));
  assert.equal(picked.openId(), 'builtin');
  picked.row('server').click();
  assert.equal(picked.openId(), 'server');
  picked.stubs.ollama.state.presence = 'ready';
  picked.stubs.ollama.state.ready = true;
  picked.stubs.ollama.change();
  assert.equal(picked.openId(), 'server', 'the owner\'s pick wins over later changes');

  const used = open(trio({ presence: 'absent' }, { presence: 'absent', detailHtml: '<button data-action="builtin.x">x</button>' }));
  used.row('builtin').querySelector('button').click();
  Object.assign(used.stubs.ollama.state, { presence: 'ready', ready: true });
  used.stubs.ollama.change();
  assert.equal(used.openId(), 'builtin', 'using a control in the open row chooses it');
});

test('acceptStart saves the accept, then the route, then finishes; a failed commit shows Retry and repeats only what is left', async (t) => {
  const h = makeHarness();
  t.after(() => h.close());
  h.stubs.ollama.state.commitError = 'disk full at C:\\private\\profile';

  h.button('acceptStart').click();
  assert.equal(h.button('acceptStart').disabled, true, 'both buttons are off while the press runs');
  assert.equal(h.button('acceptLater').disabled, true);
  await settle();
  assert.deepEqual(h.order, ['save', 'commit']);
  const problem = h.root.querySelector('.first-run-reason--problem');
  assert.equal(problem.textContent, 'Could not save your answer. Try again.');
  assert.equal(problem.getAttribute('role'), 'alert');
  assert.equal(h.button('acceptStart').textContent, 'Retry');
  assert.equal(h.button('acceptStart').disabled, false);
  assert.doesNotMatch(h.root.textContent, /private|disk full/, 'the raw error never reaches the page');
  const failure = h.logs.find((entry) => entry.event === 'setup.first_run_save_failed');
  assert.equal(failure.level, 'WARN');
  assert.deepEqual(failure.payload, { step: 'route' });

  h.stubs.ollama.state.commitError = null;
  h.button('acceptStart').click();
  await settle();
  assert.deepEqual(h.order, ['save', 'commit', 'commit', 'finish:true'], 'Retry did not save the accept again');
  assert.equal(h.stubs.ollama.calls.commits, 2);
});

test('a failed accept save and a failed finish each retry only their own step', async (t) => {
  const h = makeHarness({ saveError: 'nope' });
  t.after(() => h.close());
  h.button('acceptStart').click();
  await settle();
  assert.deepEqual(h.order, ['save']);
  assert.equal(h.stubs.ollama.calls.commits, 0, 'nothing is committed before the accept is saved');
  assert.equal(h.logs.find((entry) => entry.event === 'setup.first_run_save_failed').payload.step, 'acceptance');

  h.flags.saveError = null;
  h.flags.finishError = 'closing failed';
  h.button('acceptStart').click();
  await settle();
  assert.deepEqual(h.order, ['save', 'save', 'commit', 'finish:true']);
  assert.equal(h.button('acceptStart').textContent, 'Retry');

  h.flags.finishError = null;
  h.button('acceptStart').click();
  await settle();
  assert.deepEqual(h.order, ['save', 'save', 'commit', 'finish:true', 'finish:true'], 'only finish ran again');
});

test('the owner changing the choice clears the problem line; a route\'s own update does not', async (t) => {
  const h = makeHarness({
    routes: {
      ollama: makeRoute('ollama', { presence: 'ready', ready: true, startTarget: 'qwen3:8b', detailHtml: '<input id="pick" type="radio" value="a">' }),
      builtin: makeRoute('builtin', { presence: 'ready', ready: true, startTarget: 'file' }),
      server: makeRoute('server'),
    },
    finishError: 'x',
  });
  t.after(() => h.close());
  h.flags.finishError = 'closing failed';
  h.button('acceptStart').click();
  await settle();
  assert.ok(h.root.querySelector('.first-run-reason--problem'));
  assert.equal(h.stubs.ollama.calls.commits, 1);

  h.stubs.ollama.change();
  assert.ok(h.root.querySelector('.first-run-reason--problem'), 'a progress tick keeps the message');

  h.root.querySelector('#pick').dispatchEvent(new h.dom.window.Event('change', { bubbles: true }));
  assert.equal(h.root.querySelector('.first-run-reason--problem'), null, 'the owner changing a choice clears it');
  assert.equal(h.reason(), 'Starts a chat with qwen3:8b.');
  assert.equal(h.button('acceptStart').textContent, 'Accept and start chatting');

  h.flags.finishError = null;
  h.button('acceptStart').click();
  await settle();
  assert.equal(h.stubs.ollama.calls.commits, 2, 'a changed choice is committed again');
  assert.deepEqual(h.order.slice(-2), ['commit', 'finish:true']);
});

test('opening another row clears the problem line and commits that row', async (t) => {
  const h = makeHarness({
    routes: {
      ollama: makeRoute('ollama', { presence: 'ready', ready: true, startTarget: 'qwen3:8b', commitError: 'x' }),
      builtin: makeRoute('builtin', { presence: 'ready', ready: true, startTarget: 'file' }),
      server: makeRoute('server'),
    },
  });
  t.after(() => h.close());
  h.button('acceptStart').click();
  await settle();
  assert.ok(h.root.querySelector('.first-run-reason--problem'));
  h.row('builtin').click();
  assert.equal(h.openId(), 'builtin');
  assert.equal(h.root.querySelector('.first-run-reason--problem'), null);
  assert.equal(h.reason(), 'Starts a chat with file.');
  h.button('acceptStart').click();
  await settle();
  assert.equal(h.stubs.builtin.calls.commits, 1);
  assert.equal(h.stubs.ollama.calls.commits, 1);
  assert.deepEqual(h.order, ['save', 'commit', 'commit', 'finish:true']);
});

test('acceptLater saves the accept and finishes without starting, and never commits', async (t) => {
  const h = makeHarness();
  t.after(() => h.close());
  h.button('acceptLater').click();
  await settle();
  assert.deepEqual(h.order, ['save', 'finish:false']);
  assert.equal(h.stubs.ollama.calls.commits, 0);
});

test('changed variant builds no routes and offers one button', async (t) => {
  const h = makeHarness({ variant: 'changed' });
  t.after(() => h.close());
  for (const stub of Object.values(h.stubs)) assert.equal(stub.calls.created, 0, 'no route factory is called');
  assert.match(h.text(), /How Jenny works has changed/);
  assert.match(h.text(), /This text has changed since you accepted it\. Your chats, models and settings are untouched\./);
  assert.match(h.text(), /It runs on this computer\./);
  assert.equal(h.root.querySelector('.first-run-routes'), null);
  assert.equal(h.root.querySelector('.first-run-reason'), null);
  assert.ok(h.root.querySelector('section').classList.contains('first-run-sheet--single'));
  const buttons = h.root.querySelectorAll('[data-step-modal-action]');
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].getAttribute('data-step-modal-action'), 'acceptChanged');
  assert.equal(buttons[0].textContent, 'Accept and continue');
  buttons[0].click();
  await settle();
  assert.deepEqual(h.order, ['save', 'finish:false']);
});

test('changed variant offers Retry when the save fails', async (t) => {
  const h = makeHarness({ variant: 'changed', saveError: 'x' });
  t.after(() => h.close());
  h.button('acceptChanged').click();
  await settle();
  assert.match(h.text(), /Could not save your answer\. Try again\./);
  assert.equal(h.button('acceptChanged').textContent, 'Retry');
  assert.deepEqual(h.order, ['save']);
  h.flags.saveError = null;
  h.button('acceptChanged').click();
  await settle();
  assert.deepEqual(h.order, ['save', 'save', 'finish:false']);
});

test('reopened variant shows no points, closes with Close, and starts with the route only', async (t) => {
  const h = makeHarness({ variant: 'reopened' });
  t.after(() => h.close());
  assert.match(h.text(), /Choose where replies come from/);
  assert.doesNotMatch(h.text(), /How Jenny works|It runs on this computer/);
  assert.match(h.text(), /Cloud providers are optional and can be added later in Settings\./);
  assert.ok(h.root.querySelector('section').classList.contains('first-run-sheet--single'));
  assert.equal(h.root.querySelector('.inv-step-modal-eyebrow'), null);
  assert.equal(h.button('close').textContent, 'Close');
  assert.equal(h.button('startChatting').textContent, 'Start chatting');
  assert.equal(h.button('startChatting').disabled, false);

  h.button('close').click();
  assert.deepEqual(h.order, ['close']);
  h.button('startChatting').click();
  await settle();
  assert.deepEqual(h.order, ['close', 'commit', 'finish:true'], 'no accept is saved on the reopened sheet');
});

test('engine failed: a problem line, working buttons, quiet rows and the footer line', async (t) => {
  const h = makeHarness({ engine: 'failed' });
  t.after(() => h.close());
  const problem = h.root.querySelector('.first-run-engine-problem');
  assert.match(problem.textContent, /Jenny's engine did not start, so she cannot look for models yet\./);
  const labels = Array.from(problem.querySelectorAll('button')).map((b) => b.textContent);
  assert.deepEqual(labels, ['Try again', 'Copy details']);
  assert.equal(h.reason(), 'Start chatting turns on once Jenny\'s engine is running.');
  assert.equal(h.button('acceptStart').disabled, true);
  assert.equal(h.button('acceptLater').disabled, false);
  assert.equal(h.openId(), '', 'no row is open');
  assert.equal(h.root.querySelector('.first-run-route-detail'), null);
  assert.equal(h.row('ollama').getAttribute('aria-disabled'), 'true');
  assert.ok(h.row('ollama').querySelector('.setup-hub-glyph--muted'));
  h.row('server').click();
  assert.equal(h.openId(), '', 'rows cannot be opened');

  problem.querySelectorAll('button')[0].click();
  problem.querySelectorAll('button')[1].click();
  await settle();
  assert.deepEqual(h.order, ['engineRetry', 'copyDetails']);

  h.flags.engine = 'running';
  h.scene.refresh();
  assert.equal(h.root.querySelector('.first-run-engine-problem'), null, 'refresh re-reads the engine state');
  assert.equal(h.openId(), 'ollama');
  assert.equal(h.button('acceptStart').disabled, false);
});

test('engine failed on the reopened sheet offers Open Diagnostics; starting shows the waiting line', async (t) => {
  const h = makeHarness({ variant: 'reopened', engine: 'failed' });
  t.after(() => h.close());
  const labels = Array.from(h.root.querySelectorAll('.first-run-engine-problem button')).map((b) => b.textContent);
  assert.deepEqual(labels, ['Try again', 'Open Diagnostics']);
  h.root.querySelectorAll('.first-run-engine-problem button')[1].click();
  assert.deepEqual(h.order, ['openDiagnostics']);

  h.flags.engine = 'starting';
  h.scene.refresh();
  assert.equal(h.root.querySelector('.first-run-engine-problem'), null);
  assert.equal(h.reason(), 'Waiting for Jenny\'s engine to finish starting.');
  assert.equal(h.button('startChatting').disabled, true);
  assert.equal(h.openId(), 'ollama', 'rows render as usual while the engine starts');
});

test('the default engine reading follows the shell backend status', async (t) => {
  const make = (backend) => {
    const h = makeHarness({ deps: { getEngineState: undefined, shellState: { offline: {}, backend } } });
    t.after(() => h.close());
    return h;
  };
  assert.equal(make({ phase: 'failed' }).root.querySelectorAll('.first-run-engine-problem').length, 1);
  assert.equal(make({ phase: 'starting' }).reason(), 'Waiting for Jenny\'s engine to finish starting.');
  assert.equal(make({ phase: 'ready' }).reason(), 'Starts a chat with qwen3:8b.');
  assert.equal(make(undefined).reason(), 'Starts a chat with qwen3:8b.', 'no reading counts as running');
});

test('clicks and edits inside a row reach only that row, and focus survives a re-render', async (t) => {
  const detailHtml = '<div class="first-run-actions"><button type="button" class="btn" data-action="ollama.x">Do x</button></div>'
    + '<label for="fieldA">A</label><input id="fieldA" type="text" value="one">';
  const h = makeHarness({
    routes: {
      ollama: makeRoute('ollama', { presence: 'present', detailHtml }),
      builtin: makeRoute('builtin', { presence: 'absent', detailHtml: '<button type="button" data-action="builtin.y">y</button>' }),
      server: makeRoute('server', { presence: 'absent' }),
    },
  });
  t.after(() => h.close());
  assert.equal(h.root.querySelectorAll('.first-run-route-detail').length, 1, 'only the open row has a detail');

  h.root.querySelector('[data-action="ollama.x"]').click();
  assert.deepEqual(h.stubs.ollama.calls.actions, ['ollama.x']);
  assert.deepEqual(h.stubs.builtin.calls.actions, []);
  assert.deepEqual(h.stubs.server.calls.actions, []);
  assert.equal(h.openId(), 'ollama', 'a click inside a detail does not reopen anything');

  const field = h.root.querySelector('#fieldA');
  field.dispatchEvent(new h.dom.window.Event('input', { bubbles: true }));
  field.dispatchEvent(new h.dom.window.Event('change', { bubbles: true }));
  assert.deepEqual(h.stubs.ollama.calls.inputs, ['input:fieldA', 'change:fieldA']);
  assert.deepEqual(h.stubs.builtin.calls.inputs, []);

  field.focus();
  assert.equal(h.document.activeElement, field);
  h.stubs.ollama.change();
  const again = h.root.querySelector('#fieldA');
  assert.notEqual(again, field, 'the markup was rebuilt');
  assert.equal(h.document.activeElement, again, 'focus returned to the same field');

  const button = h.root.querySelector('[data-action="ollama.x"]');
  button.focus();
  h.stubs.ollama.change();
  assert.equal(h.document.activeElement.getAttribute('data-action'), 'ollama.x');

  h.row('ollama').focus();
  h.stubs.ollama.change();
  assert.equal(h.document.activeElement.getAttribute('data-route'), 'ollama');
});

test('arrow keys move to the next openable row, skipping an unavailable one, and Home and End jump', async (t) => {
  const h = makeHarness({
    routes: {
      ollama: makeRoute('ollama', { presence: 'present' }),
      builtin: makeRoute('builtin', { presence: 'unavailable' }),
      server: makeRoute('server', { presence: 'absent' }),
    },
  });
  t.after(() => h.close());
  const key = (el, name) => el.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));

  assert.equal(h.openId(), 'ollama');
  key(h.row('ollama'), 'ArrowDown');
  assert.equal(h.openId(), 'server');
  assert.equal(h.document.activeElement, h.row('server'));
  key(h.row('server'), 'ArrowDown');
  assert.equal(h.openId(), 'server', 'no wrap past the last row');
  key(h.row('server'), 'ArrowUp');
  assert.equal(h.openId(), 'ollama');
  key(h.row('ollama'), 'End');
  assert.equal(h.openId(), 'server');
  key(h.row('server'), 'Home');
  assert.equal(h.openId(), 'ollama');
  assert.equal(h.row('ollama').getAttribute('tabindex'), '0');
  assert.equal(h.row('server').getAttribute('tabindex'), '-1');
});

test('a missing route factory leaves the row out and logs one warning; dispose stops the rows', async (t) => {
  const h = makeHarness({
    routes: { ollama: makeRoute('ollama', { presence: 'ready', ready: true, startTarget: 'qwen3:8b' }), builtin: makeRoute('builtin') },
  });
  t.after(() => h.dom.window.close());
  assert.equal(h.row('server'), null);
  assert.equal(h.logs.filter((entry) => entry.event === 'setup.first_run_route_missing').length, 1);
  assert.deepEqual(h.logs.find((entry) => entry.event === 'setup.first_run_route_missing').payload, { route: 'server' });
  assert.equal(h.stubs.ollama.calls.mounts, 1);
  h.scene.refresh();
  assert.equal(h.logs.filter((entry) => entry.event === 'setup.first_run_route_missing').length, 1, 'logged once, not per render');
  h.scene.dispose();
  assert.equal(h.stubs.ollama.calls.disposes, 1);
  assert.equal(h.stubs.builtin.calls.disposes, 1);
  h.root.innerHTML = '';
  h.stubs.ollama.change();
  assert.equal(h.root.innerHTML, '', 'a late change after dispose draws nothing');
});

test('routes get the scene deps plus onChange, isLocalOnly and escapeHtml', async (t) => {
  const h = makeHarness({ localOnly: true });
  t.after(() => h.close());
  const deps = h.stubs.ollama.calls.deps;
  assert.equal(typeof deps.onChange, 'function');
  assert.equal(deps.isLocalOnly(), true);
  assert.equal(deps.escapeHtml('<a>'), '&lt;a&gt;');
  assert.equal(deps.shellState, h.deps.shellState);
  assert.equal(deps.appendClientLog, h.deps.appendClientLog);
});

test('DISCLOSURE_VERSION is still 1', () => {
  assert.equal(DISCLOSURE_VERSION, '1');
});

test('a change in a closed row redraws only when that row shows something new', (t) => {
  const h = makeHarness();
  t.after(() => h.dom.window.close());
  const marker = () => h.root.querySelector('.first-run-routes');
  const before = marker();
  h.stubs.server.change();
  assert.equal(marker(), before, 'a closed row with nothing new keeps the page as it is (no redraw under typing)');
  h.stubs.server.state.badgeHtml = '<span class="x">Checking</span>';
  h.stubs.server.change();
  assert.notEqual(marker(), before, 'a new badge on a closed row redraws');
  assert.ok(h.root.querySelector('[data-route="server"] .x'));
  const open = marker();
  h.stubs.ollama.change();
  assert.notEqual(marker(), open, 'the open row always redraws (its detail may have moved)');
});

test('a focused model radio keeps focus across a redraw, and a pressed button holds the redraw until release', async (t) => {
  const h = makeHarness();
  t.after(() => h.dom.window.close());
  h.stubs.ollama.state.detailHtml = '<label><input type="radio" name="firstRunModel" value="a"> A</label>'
    + '<label><input type="radio" name="firstRunModel" value="b"> B</label><button data-action="ollama.cancel">Cancel</button>';
  h.stubs.ollama.change();
  h.root.querySelector('input[value="b"]').focus();
  h.stubs.ollama.change();
  const active = h.document.activeElement;
  assert.equal(active.name, 'firstRunModel');
  assert.equal(active.value, 'b', 'focus returns to the same radio, not the page');

  const button = h.root.querySelector('[data-action="ollama.cancel"]');
  button.dispatchEvent(new h.dom.window.Event('pointerdown', { bubbles: true }));
  h.stubs.ollama.change();
  assert.equal(h.root.querySelector('[data-action="ollama.cancel"]'), button, 'no redraw while the button is held');
  h.document.dispatchEvent(new h.dom.window.Event('pointerup', { bubbles: true }));
  await settle();
  assert.notEqual(h.root.querySelector('[data-action="ollama.cancel"]'), button, 'the held redraw runs after release');
});

test('D1 A: Docker sandbox toggle appears only on first variant when setupOffer is true, keeps focus, and commits without blocking finish', async (t) => {
  const hidden = makeHarness({ deps: { commandSandbox: { getState: async () => ({ setupOffer: false }), setEnabled: async () => ({ ok: true }) } } });
  t.after(() => hidden.dom.window.close());
  await settle();
  assert.equal(hidden.root.querySelector('#firstRunCommandSandbox'), null, 'hidden when setupOffer is false');

  const changedCalls = [];
  const changed = makeHarness({ variant: 'changed', deps: { commandSandbox: { getState: async () => { changedCalls.push('get'); return { setupOffer: true }; }, setEnabled: async () => ({ ok: true }) } } });
  t.after(() => changed.dom.window.close());
  await settle();
  assert.equal(changed.root.querySelector('#firstRunCommandSandbox'), null);
  assert.deepEqual(changedCalls, []);

  const enabledCalls = [];
  const h = makeHarness({
    deps: {
      commandSandbox: {
        getState: async () => ({ setupOffer: true }),
        setEnabled: async (payload) => { enabledCalls.push(payload); h.order.push('sandbox'); throw new Error('docker stopped'); },
      },
    },
  });
  t.after(() => h.dom.window.close());
  await settle();
  const toggle = h.root.querySelector('#firstRunCommandSandbox');
  assert.ok(toggle, 'shown when Docker is found on a new profile');
  assert.equal(toggle.getAttribute('aria-checked'), 'true', 'default on');
  toggle.focus();
  toggle.click();
  const toggled = h.root.querySelector('#firstRunCommandSandbox');
  assert.equal(toggled.getAttribute('aria-checked'), 'false');
  assert.equal(h.document.activeElement, toggled, 'focus stays on toggle after redraw');
  h.root.querySelector('[data-step-modal-action="acceptStart"]').click();
  await settle();
  assert.deepEqual(enabledCalls, [{ enabled: false }]);
  assert.deepEqual(h.order, ['save', 'commit', 'finish:true', 'sandbox'], 'after finish, which needs the engine the sandbox restarts');
});
