'use strict';

// new-test-file: row 224 C6, the Debug tab (a new surface)

/* The Debug tab's view: toolbar (paused place and step buttons), call stack, variables with
 * watch, and the debug console. The panel is driven with a hand-written fake session that has
 * the shape of the renderer session client, so these cases cover only what the panel paints and
 * which session action each control calls. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { createIdeDebugPanel, describeDebugError } = require('../renderer/features/renderer-ide-debug-panel');
const actionButton = require('../renderer/inventory/action-button');

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

function baseState(over) {
  return Object.assign({
    state: 'idle', kind: null, reason: '', lastError: null, threadId: null, frames: [], selectedFrameId: null,
    scopes: [], variables: new Map(), expanded: new Set(), paused: null, watches: [], console: [],
  }, over || {});
}

const ACTIONS = ['continue', 'pause', 'next', 'stepIn', 'stepOut', 'restart', 'stop', 'selectFrame', 'toggleExpand',
  'addWatch', 'removeWatch', 'evaluateConsole', 'clearConsole'];

function fakeSession(initial) {
  const fake = { state: baseState(initial), listeners: new Set(), calls: [] };
  fake.getState = () => fake.state;
  fake.onChange = (listener) => {
    fake.listeners.add(listener);
    return () => fake.listeners.delete(listener);
  };
  for (const name of ACTIONS) fake[name] = (...args) => { fake.calls.push([name, ...args]); };
  fake.set = (over) => { fake.state = baseState(Object.assign({}, fake.state, over)); };
  fake.emit = (why = 'test') => { for (const listener of [...fake.listeners]) listener(why); };
  return fake;
}

function setup(initial, opts) {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
  const mount = dom.window.document.getElementById('host');
  const session = fakeSession(initial);
  const env = { active: true, mount, opened: [] };
  const panel = createIdeDebugPanel({
    getMountEl: () => env.mount,
    isActivePanel: () => env.active,
    session,
    escapeHtml: (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    actionButton,
    onOpenFrame: (path, line) => env.opened.push([path, line]),
    getStartHint: () => 'Press F5 to debug the open file.',
    ...(opts || {}),
  });
  panel.render();
  return { dom, mount, session, panel, env };
}

const q = (mount, selector) => mount.querySelector(selector);
const qa = (mount, selector) => [...mount.querySelectorAll(selector)];
const button = (mount, action) => q(mount, `[data-ide-debug-action="${action}"]`);
const key = (dom, el, name) => el.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));

const FRAMES = [
  { id: 1, name: 'compute', line: 7, column: 1, source: { path: 'src/app.py', name: 'app.py' } },
  { id: 2, name: 'lib_call', line: 3, column: 1, source: { path: null, name: 'socket.py', outside: true } },
];
const PAUSED = { state: 'paused', frames: FRAMES, selectedFrameId: 1, paused: { path: 'src/app.py', line: 7, name: 'compute', top: true } };

test('idle: status, disabled buttons, start hint and empty lists', () => {
  const { mount } = setup();
  assert.equal(q(mount, '.ide-terminal-status').textContent, 'Not debugging');
  for (const action of ['continue', 'next', 'stepIn', 'stepOut', 'restart', 'stop']) {
    assert.equal(button(mount, action).disabled, true, `${action} disabled`);
  }
  assert.equal(q(mount, '.ide-debug-console').textContent.trim(), 'Press F5 to debug the open file.');
  const sections = qa(mount, '.ide-debug-section');
  assert.equal(sections.length, 3);
  assert.deepEqual(sections.map((s) => s.querySelector('h4').firstElementChild.textContent), ['Call stack', 'Variables', 'Console']);
  assert.match(sections[0].textContent, /Not paused\./);
  assert.match(sections[1].textContent, /Not paused\./);
  assert.ok(sections.every((s) => s.getAttribute('role') === 'region' && s.getAttribute('aria-label')));
});

test('paused: status with the path in the title, enabled buttons, frame rows', () => {
  const { mount } = setup(PAUSED);
  const status = q(mount, '.ide-terminal-status');
  assert.equal(status.textContent, 'Paused at app.py:7');
  assert.equal(status.title, 'src/app.py');
  assert.ok(status.classList.contains('ide-terminal-status--warn'));
  for (const action of ['continue', 'next', 'stepIn', 'stepOut', 'restart', 'stop']) {
    assert.equal(button(mount, action).disabled, false, `${action} enabled`);
  }
  assert.equal(button(mount, 'continue').title, 'Continue (F5)');
  assert.equal(button(mount, 'stepOut').title, 'Step out (Shift+F11)');
  const rows = qa(mount, '[data-ide-debug-frame]');
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /compute/);
  assert.match(rows[0].textContent, /app\.py:7/);
  assert.ok(rows[0].classList.contains('ide-debug-row--selected'));
  assert.equal(rows[0].getAttribute('aria-selected'), 'true');
  assert.equal(rows[0].getAttribute('tabindex'), '0');
  assert.equal(rows[1].getAttribute('aria-selected'), 'false');
  assert.ok(rows[1].classList.contains('ide-debug-row--outside'));
  assert.match(rows[1].textContent, /lib_call/);
  assert.match(rows[1].textContent, /socket\.py/);
  assert.doesNotMatch(rows[1].textContent, /socket\.py:3/);
});

test('paused outside the project says so', () => {
  const { mount } = setup({ state: 'paused', frames: [FRAMES[1]], selectedFrameId: 2, paused: null });
  assert.equal(q(mount, '.ide-terminal-status').textContent, 'Paused (outside the project)');
});

test('clicking a frame selects it and opens its file; an outside frame only selects', () => {
  const { mount, session, env } = setup(PAUSED);
  const rows = qa(mount, '[data-ide-debug-frame]');
  rows[0].click();
  rows[1].click();
  assert.deepEqual(session.calls, [['selectFrame', 1], ['selectFrame', 2]]);
  assert.deepEqual(env.opened, [['src/app.py', 7]]);
});

test('Enter on a frame row selects it', () => {
  const { dom, mount, session } = setup(PAUSED);
  key(dom, qa(mount, '[data-ide-debug-frame]')[1], 'Enter');
  assert.deepEqual(session.calls, [['selectFrame', 2]]);
});

function varsState(items, extra) {
  return Object.assign({}, PAUSED, {
    scopes: [{ name: 'Locals', variablesReference: 10, expensive: false }, { name: 'Globals', variablesReference: 11, expensive: true }],
    expanded: new Set([10]),
    variables: new Map([[10, { loading: false, items, error: '' }]]),
  }, extra || {});
}

test('variables: scopes, an expanded scope, and expandable rows toggle on click and Enter', () => {
  const items = [
    { name: 'x', value: '1', type: 'int', variablesReference: 0 },
    { name: 'obj', value: 'Point', type: 'Point', variablesReference: 20 },
  ];
  const { dom, mount, session } = setup(varsState(items, {
    expanded: new Set([10, 20]),
    variables: new Map([[10, { loading: false, items, error: '' }], [20, { loading: false, items: [{ name: 'px', value: '5', type: 'int', variablesReference: 0 }], error: '' }]]),
  }));
  const scopes = qa(mount, '.ide-debug-scope');
  assert.deepEqual(scopes.map((s) => s.querySelector('.ide-debug-name').textContent), ['Locals', 'Globals']);
  assert.equal(scopes[0].getAttribute('aria-expanded'), 'true');
  assert.equal(scopes[1].getAttribute('aria-expanded'), 'false');
  const vars = qa(mount, '.ide-debug-variable');
  assert.equal(vars.length, 3);
  assert.match(vars[0].textContent, /x: 1/);
  assert.equal(vars[0].title, 'int');
  assert.equal(vars[0].hasAttribute('aria-expanded'), false);
  assert.equal(vars[0].querySelector('.inv-disclosure-chevron'), null, 'a leaf value has no chevron');
  assert.equal(scopes[0].querySelectorAll('.inv-disclosure-chevron.is-open').length, 1, 'an open scope turns its chevron');
  assert.equal(scopes[1].querySelectorAll('.inv-disclosure-chevron').length, 1);
  assert.equal(scopes[1].querySelectorAll('.inv-disclosure-chevron.is-open').length, 0, 'a closed scope keeps it unturned');
  assert.equal(vars[1].getAttribute('aria-expanded'), 'true');
  assert.ok(vars[2].classList.contains('ide-debug-row--child'));
  scopes[1].click();
  vars[1].click();
  key(dom, vars[1], 'Enter');
  vars[0].click();
  assert.deepEqual(session.calls, [['toggleExpand', 11], ['toggleExpand', 20], ['toggleExpand', 20]]);
});

test('variables: loading and error entries, and the 2,000-row cap', () => {
  const loading = setup(varsState([], { variables: new Map([[10, { loading: true, items: [], error: '' }]]) }));
  assert.match(q(loading.mount, '.ide-debug-section:nth-child(2)').textContent, /Loading\.\.\./);
  const failed = setup(varsState([], { variables: new Map([[10, { loading: false, items: [], error: 'failed' }]]) }));
  assert.match(q(failed.mount, '.ide-debug-section:nth-child(2)').textContent, /Could not read the values\./);
  const many = Array.from({ length: 2500 }, (_, i) => ({ name: `v${i}`, value: String(i), type: '', variablesReference: 0 }));
  const capped = setup(varsState(many));
  assert.equal(qa(capped.mount, '.ide-debug-variable').length, 2000);
  assert.match(capped.mount.textContent, /More values are not shown\./);
  const exact = setup(varsState(many.slice(0, 2000)));
  assert.doesNotMatch(exact.mount.textContent, /More values are not shown\./);
});

test('watch: Enter adds the expression and clears the field; errors show muted; Remove calls removeWatch', () => {
  const { dom, mount, session } = setup(Object.assign({}, PAUSED, {
    watches: [
      { id: 4, expression: 'a + 1', result: '3', type: 'int', variablesReference: 0, error: '' },
      { id: 5, expression: 'nope', result: '', type: '', variablesReference: 0, error: 'name not defined' },
    ],
  }));
  const rows = qa(mount, '.ide-debug-watch');
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /a \+ 1 = 3/);
  assert.ok(rows[1].classList.contains('ide-debug-row--error'));
  assert.match(rows[1].textContent, /name not defined/);
  const field = q(mount, 'input[data-ide-debug-input="watch"]');
  assert.equal(field.getAttribute('placeholder'), 'Add expression');
  assert.equal(field.getAttribute('aria-label'), 'Add a watch expression');
  field.value = 'total';
  key(dom, field, 'Enter');
  assert.deepEqual(session.calls, [['addWatch', 'total']]);
  assert.equal(field.value, '');
  key(dom, field, 'Enter');
  assert.equal(session.calls.length, 1, 'an empty field adds nothing');
  const remove = rows[1].querySelector('[data-ide-debug-action="removeWatch"]');
  assert.equal(remove.title, 'Remove');
  remove.click();
  assert.deepEqual(session.calls[1], ['removeWatch', 5]);
});

test('console: lines are escaped text, Enter evaluates, ArrowUp recalls, Clear clears, the input survives a render', async () => {
  const { dom, mount, session } = setup({
    state: 'running',
    console: [{ category: 'stdout', text: '<b>x</b>' }, { category: 'stderr', text: 'bad' }, { category: 'session', text: 'ended' }],
  });
  const log = q(mount, '.ide-debug-console');
  assert.equal(log.getAttribute('role'), 'log');
  assert.equal(log.getAttribute('aria-live'), 'polite');
  const lines = qa(mount, '.ide-debug-console-line');
  assert.equal(lines.length, 3);
  assert.equal(lines[0].textContent, '<b>x</b>');
  assert.equal(log.querySelector('b'), null);
  assert.ok(lines[1].classList.contains('ide-debug-console-line--stderr'));
  assert.ok(lines[2].classList.contains('ide-debug-console-line--session'));

  const input = q(mount, 'input[data-ide-debug-input="console"]');
  assert.equal(input.getAttribute('placeholder'), 'Evaluate an expression');
  assert.equal(input.getAttribute('aria-label'), 'Debug console input');
  input.value = 'x + 1';
  key(dom, input, 'Enter');
  assert.deepEqual(session.calls, [['evaluateConsole', 'x + 1']]);
  assert.equal(input.value, '');
  input.value = 'y';
  key(dom, input, 'Enter');
  key(dom, input, 'ArrowUp');
  assert.equal(input.value, 'y');
  key(dom, input, 'ArrowUp');
  assert.equal(input.value, 'x + 1');
  key(dom, input, 'ArrowDown');
  assert.equal(input.value, 'y');
  key(dom, input, 'ArrowDown');
  assert.equal(input.value, '');

  input.value = 'half typed';
  session.set({ state: 'running', console: [...session.state.console, { category: 'result', text: 'more' }] });
  session.emit();
  await flush();
  assert.equal(qa(mount, '.ide-debug-console-line').length, 4);
  assert.equal(q(mount, 'input[data-ide-debug-input="console"]'), input, 'same node');
  assert.equal(input.value, 'half typed');

  button(mount, 'clearConsole').click();
  assert.deepEqual(session.calls.at(-1), ['clearConsole']);
});

test('running: the first button is Pause and calls pause()', () => {
  const { mount, session } = setup({ state: 'running' });
  const first = q(mount, '.ide-debug-toolbar [data-ide-debug-action]');
  assert.equal(first.dataset.ideDebugAction, 'pause');
  assert.equal(first.textContent, 'Pause');
  assert.equal(first.disabled, false);
  assert.equal(q(mount, '.ide-terminal-status').textContent, 'Running');
  assert.equal(button(mount, 'next').disabled, true);
  assert.equal(button(mount, 'restart').disabled, false);
  assert.equal(button(mount, 'stop').disabled, false);
  first.click();
  assert.deepEqual(session.calls, [['pause']]);
});

test('render does nothing while the panel is not active; a burst of changes renders once', async () => {
  const { mount, session, env } = setup();
  env.active = false;
  session.set({ state: 'running' });
  session.emit();
  await flush();
  assert.equal(q(mount, '.ide-terminal-status').textContent, 'Not debugging');

  env.active = true;
  let reads = 0;
  const read = session.getState;
  session.getState = () => { reads += 1; return read(); };
  session.emit();
  session.emit();
  session.emit();
  await flush();
  assert.equal(reads, 1, 'three notifications, one render');
  assert.equal(q(mount, '.ide-terminal-status').textContent, 'Running');
});

test('dispose unsubscribes and stops reacting to clicks', async () => {
  const { mount, session, panel } = setup(PAUSED);
  panel.dispose();
  assert.equal(session.listeners.size, 0);
  qa(mount, '[data-ide-debug-frame]')[0].click();
  assert.deepEqual(session.calls, []);
});

test('the skeleton is built again when the mount element changes', () => {
  const { dom, session, env } = setup(PAUSED);
  const other = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(other);
  env.mount = other;
  session.emit();
  return flush().then(() => {
    assert.equal(qa(other, '[data-ide-debug-frame]').length, 2);
    qa(other, '[data-ide-debug-frame]')[1].click();
    assert.deepEqual(session.calls, [['selectFrame', 2]]);
  });
});

test('describeDebugError covers every code and hint', () => {
  const d = (code, hint, message) => describeDebugError({ code, hint: hint || null, message: message || '' });
  assert.match(d('needs_trust'), /Allow language tools for this project first/);
  for (const code of ['not_found', 'unsupported_program', 'bad_override']) {
    assert.match(d(code, 'install_debugpy'), /python -m pip install debugpy/);
    assert.match(d(code, 'install_lldb_dap'), /lldb-dap was not found/);
    assert.match(d(code, 'install_gdb'), /gdb 14 or later/);
    assert.equal(d(code, 'install_node'), "Node.js was not found on this project's PATH.");
    assert.equal(d(code), 'No debugger was found for this file.');
  }
  assert.equal(d('unsupported_language'), 'Files of this language cannot be debugged yet.');
  assert.equal(d('bad_program'), 'The file to debug must be saved inside the project.');
  assert.equal(d('bad_cwd'), 'The working folder must be inside the project.');
  assert.equal(d('busy'), 'A debug session is already running. Stop it first.');
  assert.equal(d('disabled'), 'Debugging is turned off.');
  assert.equal(d('no_root'), 'Open a project folder first.');
  assert.equal(d('adapter_failed'), 'The debugger stopped while starting.');
  assert.equal(d('adapter_failed', 'install_debugpy'), "The debugger stopped while starting. Install debugpy for this project's Python.");
  assert.equal(d('launch_failed', null, 'boom'), 'The program could not be started: boom');
  assert.equal(d('launch_failed'), 'The program could not be started.');
  assert.equal(d('launch_failed', null, 'x'.repeat(400)).length, 'The program could not be started: '.length + 300);
  assert.equal(d('weird'), 'Debugging could not start (weird).');
  assert.equal(describeDebugError(null), 'Debugging could not start (unknown).');
  assert.equal(describeDebugError({ code: 'busy' }, (k, text) => `T:${text}`), 'T:A debug session is already running. Stop it first.');
});

test('idle with a last error shows the described error with the error class', () => {
  const { mount } = setup({ lastError: { code: 'no_root', hint: null, message: '' } });
  const status = q(mount, '.ide-terminal-status');
  assert.equal(status.textContent, 'Open a project folder first.');
  assert.ok(status.classList.contains('ide-debug-status--error'));
});

test('row 236 W3.2: output events across one frame paint the console once, to the same result', async () => {
  const frames = [];
  const { mount, session } = setup({ state: 'running', console: [] }, { requestFrame: (fn) => { frames.push(fn); return frames.length; }, cancelFrame: () => {} });
  const log = q(mount, '.ide-debug-console');
  let owner = log;
  while (owner && !Object.getOwnPropertyDescriptor(owner, 'innerHTML')) owner = Object.getPrototypeOf(owner);
  const proto = Object.getOwnPropertyDescriptor(owner, 'innerHTML');
  let paints = 0;
  Object.defineProperty(log, 'innerHTML', {
    configurable: true,
    get() { return proto.get.call(this); },
    set(value) { paints += 1; proto.set.call(this, value); },
  });
  const texts = [];
  for (let n = 0; n < 5; n += 1) {
    texts.push({ category: 'stdout', text: `line ${n}` });
    session.set({ state: 'running', console: [...texts] });
    session.emit('console');
    await flush(); // each real output event is its own task
  }
  assert.equal(paints, 0, 'nothing is painted before the frame');
  assert.equal(frames.length, 1, 'one frame is asked for');
  for (const run of frames.splice(0)) run();
  assert.equal(paints, 1);
  assert.deepEqual(qa(mount, '.ide-debug-console-line').map((el) => el.textContent), texts.map((line) => line.text));
  session.set({ state: 'running', console: [...texts, { category: 'stderr', text: 'after' }] });
  session.emit('console');
  await flush();
  assert.equal(frames.length, 1, 'the next frame is asked for once the last one ran');
});

test('row 236 W3.2: a state change is not held for the frame, and a disposed panel paints nothing', async () => {
  const frames = [];
  const { mount, session, panel } = setup({ state: 'running', console: [] }, { requestFrame: (fn) => { frames.push(fn); return frames.length; }, cancelFrame: () => {} });
  session.set({ state: 'paused', frames: FRAMES, selectedFrameId: 1, paused: PAUSED.paused });
  session.emit('paused');
  await flush();
  assert.equal(mount.textContent.includes('compute'), true, 'the paused place is painted without waiting for a frame');
  session.set({ console: [{ category: 'stdout', text: 'late' }] });
  session.emit('console');
  await flush();
  panel.dispose();
  for (const run of frames.splice(0)) run();
  assert.equal(qa(mount, '.ide-debug-console-line').length, 0);
});
