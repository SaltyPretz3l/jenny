'use strict';

// The terminal on the phone (row 277, Wave 4): reading the output into rows, typing, the keys row, how it ends and the
// "more" sheet. The real xterm package interprets the output, unopened, as on the phone.
// new-test-file: views/terminal-view.js and remote-terminal-screen.js are a new phone surface.

const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');
const { Terminal } = require('@xterm/xterm');

const { createRemoteState } = require('../../renderer/remote/remote-state');
const { jt } = require('../../renderer/remote/remote-i18n');
const { createTerminalScreen } = require('../../renderer/remote/remote-terminal-screen');
const { createTerminalView } = require('../../renderer/remote/views/terminal-view');

const HOSTILE = '<img src=x onerror=alert(1)>';
const refusal = (reason, detail = '') => Object.assign(new Error(reason), { reason, detail });
const refuse = (reason, detail) => () => { throw refusal(reason, detail); };
const settle = () => new Promise((resolve) => { setTimeout(resolve, 60); });

function gate() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('an unopened xterm interprets writes, colours, cursor moves, clear screen and the alternate buffer', async () => {
  const term = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
  const write = (text) => new Promise((resolve) => { term.write(text, resolve); });
  const replies = [];
  term.onData((data) => replies.push(data));
  await write('a\x1b[31;1mb\x1b[0m\x1b[3;5Hc\x1b[6n');
  const buffer = () => term.buffer.active;
  assert.equal(buffer().getLine(0).translateToString(true), 'ab');
  assert.equal(buffer().getLine(0).getCell(1).getFgColor(), 1);
  assert.ok(buffer().getLine(0).getCell(1).isBold());
  assert.equal(buffer().getLine(2).translateToString(true), '    c');
  assert.deepEqual(replies, ['\x1b[3;6R']);
  await write('\x1b[2J');
  assert.equal(buffer().getLine(0).translateToString(true), '');
  await write('\x1b[?1049h\x1b[?1h');
  assert.equal(buffer().type, 'alternate');
  assert.equal(term.modes.applicationCursorKeysMode, true);
  term.dispose();
});

test('a screen drawn piece by piece reads as one drawn at once, also past a full scrollback', async () => {
  const { document } = new JSDOM('<!doctype html><body></body>').window;
  const term = new Terminal({ cols: 20, rows: 6, scrollback: 40, allowProposedApi: true });
  const write = (text) => new Promise((resolve) => { term.write(text, resolve); });
  const screen = createTerminalScreen(document, term);
  const pieces = ['one\r\n', 'two\x1b[31m red\x1b[0m\r\n', '\x1b[1Aup', '\x1b[2J\x1b[H', '\x1b[3J', '\x1b[?1049hfull', '\x1b[?1049l', '\x1bc',
    ...[1, 3, 39, 41, 60, 200].map((count) => Array.from({ length: count }, (_, n) => `line ${count}.${n}\r\n`).join('')), 'a\rb', '\x1b[4A\x1b[2Kgone\r\n'];
  for (let n = 0; n < 60; n += 1) {
    if (n % 17 === 16) term.resize(20 + (n % 3) * 7, 6 + (n % 2));
    if (n === 45) term.clear();
    await write(pieces[(n * 7) % pieces.length]);
    screen.paint();
    const fresh = createTerminalScreen(document, term);
    fresh.paint();
    assert.equal(screen.node.innerHTML, fresh.node.innerHTML, `after piece ${n}`);
  }
  term.dispose();
});

// `answers[operation](params, nth)` is what the PC says. A read waits until the test answers it, as the PC's does.
function rig(t, {
  params = { session_id: 's1' }, answers = {}, size = { width: 320, height: 320 },
} = {}) {
  const dom = new JSDOM('<!doctype html><body><div class="rp-app"><div class="rp-shell"><div id="host"></div></div></div></body>', { pretendToBeVisual: true });
  const win = dom.window;
  const doc = win.document;
  const frames = [];
  win.jennyRemoteChunks = { terminal: { Terminal } };
  // A frame comes at the next turn of the loop, so a busy computer cannot make a test miss one.
  win.requestAnimationFrame = (fn) => { const id = setImmediate(fn); frames.push(id); return frames.length; };
  win.cancelAnimationFrame = (id) => clearImmediate(frames[id - 1]);
  Object.defineProperty(win.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => size.width });
  Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => size.height });
  win.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 80, height: 16 });
  const copied = [];
  Object.defineProperty(win.navigator, 'clipboard', { value: { writeText: async (text) => { copied.push(text); } } });
  let visibility = 'visible';
  Object.defineProperty(doc, 'visibilityState', { get: () => visibility });
  const calls = [];
  const reads = [];
  const headers = [];
  const timers = [];
  const view = createTerminalView({
    state: createRemoteState({ storage: { getItem: () => null, setItem() {}, removeItem() {} } }),
    jt,
    env: {
      setTimer: (fn, ms) => timers.push({ fn, ms }),
      clearTimer: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
    },
    transport: {
      async command(operation, given) {
        calls.push([operation, given]);
        const nth = calls.filter((call) => call[0] === operation).length;
        if (answers[operation]) return answers[operation](given, nth);
        if (operation === 'terminal.open') return { terminal_id: 'rterm_1', from: 0, shell: 'pwsh', resumed: false };
        if (operation === 'terminal.read') { const read = gate(); reads.push(read); return read.promise; }
        return {};
      },
    },
    nav: { go() {}, back() {}, setHeader: (header) => headers.push(header), refresh: async () => {} },
  });
  const host = doc.getElementById('host');
  view.mount(host, { name: 'Garden', backTo: { route: 'chat', params: {} }, ...params });
  let left = false;
  const leave = () => { if (!left) view.unmount(); left = true; };
  t.after(() => { leave(); win.close(); });
  const q = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const key = (name) => all('[data-key]').find((node) => node.getAttribute('data-key') === name);
  let at = 0;
  const w = {
    win, doc, q, all, key, calls, headers, timers, copied, size, leave,
    asked: (operation) => calls.filter((call) => call[0] === operation).map((call) => call[1]),
    written: () => calls.filter((call) => call[0] === 'terminal.write').map((call) => call[1].data),
    field: () => q('.rp-term__foot .inv-text-field-control'),
    rows: () => all('.rp-term__row').map((node) => node.textContent),
    text: () => w.rows().join('\n').trimEnd(),
    notice: () => q('[data-role="term-notice"]').textContent,
    ended: () => q('[data-role="term-ended"]')?.textContent,
    sub: () => headers.at(-1).sub,
    // Answers the read that is waiting.
    async output(text, more = {}) {
      at += text.length;
      reads.at(-1).resolve({ text, next: at, missed: false, ended: '', exit_code: null, ...more });
      await settle();
    },
    async fail(error) { reads.at(-1).reject(error); await settle(); },
    async tap(name) {
      const node = key(name);
      assert.ok(node, `a control ${name}`);
      node.click();
      await settle();
    },
    async type(value) {
      w.field().value = value;
      w.field().dispatchEvent(new win.Event('input', { bubbles: true }));
    },
    async enter() {
      w.field().dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await settle();
    },
    async more() { headers.at(-1).trailing.click(); await settle(); },
    async see(state) { visibility = state; doc.dispatchEvent(new win.Event('visibilitychange')); await settle(); },
    runTimers: async () => { for (const timer of timers.splice(0)) timer.fn?.(); await settle(); },
  };
  return w;
}

async function open(t, options) {
  const w = rig(t, options);
  await settle();
  return w;
}

test('opens in the chat’s folder at the measured size and draws the output as text with its colours', async (t) => {
  const w = await open(t);
  assert.deepEqual(w.asked('terminal.open'), [{ session_id: 's1', cols: 40, rows: 20 }]);
  assert.deepEqual([w.headers.at(-1).title, w.sub()], ['Terminal', 'Garden · pwsh']);
  assert.deepEqual(w.asked('terminal.read'), [{ terminal_id: 'rterm_1', after: 0 }]);
  await w.output(`${HOSTILE}\r\n\x1b[32;1mok\x1b[0m \x1b[38;5;200mp\x1b[38;2;1;2;3mq\x1b[0m\x1b[7mi\x1b[0m 漢字\r\n$ `);
  assert.equal(w.rows()[0], HOSTILE);
  assert.equal(w.q('img'), null);
  assert.equal(w.rows()[1], 'ok pqi 漢字');
  const span = (text) => w.all('.rp-term__row span').find((node) => node.textContent === text);
  assert.match(span('ok').className, /rp-tfg2/);
  assert.match(span('ok').className, /rp-tbold/);
  assert.equal(span('p').style.getPropertyValue('--rp-tfg'), 'rgb(255,0,215)');
  assert.equal(span('q').style.getPropertyValue('--rp-tfg'), 'rgb(1,2,3)');
  assert.match(span('i').className, /rp-tinv/);
  assert.equal(w.all('.rp-tcursor').length, 1);
  assert.equal(w.q('.rp-tcursor').closest('.rp-term__row'), w.all('.rp-term__row')[2]);
  assert.equal(w.q('[role="log"]').getAttribute('aria-live'), 'off');
  // The library's own drawing would write style elements, which the page's policy refuses.
  assert.equal(w.q('style'), null);
  assert.equal(w.q('.xterm'), null);
  assert.deepEqual(w.asked('terminal.read').at(-1).after > 0, true);
});

test('a project’s terminal: a line goes with Enter, an empty Enter is just a return, a double tap on Send sends once', async (t) => {
  const w = await open(t, { params: { project_id: 'p1' } });
  assert.deepEqual(w.asked('terminal.open'), [{ project_id: 'p1', cols: 40, rows: 20 }]);
  const field = w.field();
  assert.deepEqual(['placeholder', 'autocapitalize', 'autocorrect', 'spellcheck', 'enterkeyhint'].map((name) => field.getAttribute(name)),
    ['Type a command', 'off', 'off', 'false', 'send']);
  await w.type('dir');
  await w.enter();
  assert.equal(field.value, '');
  await w.enter();
  await w.type('git status');
  w.key('send').click();
  w.key('send').click();
  await settle();
  assert.deepEqual(w.asked('terminal.write'), [
    { terminal_id: 'rterm_1', data: 'dir\r' }, { terminal_id: 'rterm_1', data: '\r' }, { terminal_id: 'rterm_1', data: 'git status\r' },
  ]);
});

test('the keys row sends each key’s bytes, Tab sends the typed text first, and pressing one keeps the keyboard', async (t) => {
  const w = await open(t);
  for (const name of ['ctrl-c', 'esc', 'up', 'down', 'left', 'right', 'ctrl-d', 'ctrl-z', 'ctrl-l', 'tab']) await w.tap(name);
  assert.deepEqual(w.written(), ['\x03', '\x1b', '\x1b[A', '\x1b[B', '\x1b[D', '\x1b[C', '\x04', '\x1a', '\x0c', '\t']);
  await w.type('cd Do');
  await w.tap('tab');
  assert.deepEqual(w.written().slice(-2), ['cd Do', '\t']);
  assert.equal(w.field().value, '');
  for (const name of ['ctrl-c', 'send']) {
    const press = new w.win.Event('pointerdown', { bubbles: true, cancelable: true });
    w.key(name).dispatchEvent(press);
    assert.equal(press.defaultPrevented, true, name);
  }
});

test('up and down walk this visit’s sent lines; a full-screen program gets every key itself', async (t) => {
  const w = await open(t);
  await w.type('one');
  await w.enter();
  await w.type('two');
  await w.enter();
  w.field().focus();
  await w.type('thr');
  const sent = w.written().length;
  await w.tap('up');
  assert.equal(w.field().value, 'two');
  await w.tap('up');
  await w.tap('up');
  assert.equal(w.field().value, 'one');
  await w.tap('down');
  await w.tap('down');
  assert.equal(w.field().value, 'thr');
  await w.tap('down');
  assert.equal(w.field().value, 'thr');
  assert.equal(w.written().length, sent);
  await w.output('\x1b[?1049h\x1b[?1h');
  await w.tap('up');
  await w.tap('left');
  assert.deepEqual(w.written().slice(sent), ['\x1bOA', '\x1bOD']);
  assert.equal(w.field().value, 'thr');
});

test('writes go one after another, and one that fails says so and drops what was typed behind it', async (t) => {
  const first = gate();
  const w = await open(t, { answers: { 'terminal.write': (_, nth) => (nth === 1 ? first.promise : {}) } });
  await w.tap('ctrl-c');
  await w.tap('ctrl-d');
  assert.deepEqual(w.written(), ['\x03']);
  first.reject(refusal('network'));
  await settle();
  assert.deepEqual(w.written(), ['\x03'], 'a command does not run without the one before it');
  assert.equal(w.notice(), 'Could not reach your PC.');
  await w.tap('ctrl-c');
  assert.deepEqual(w.written(), ['\x03', '\x03']);
  assert.equal(w.notice(), '');
  const failing = await open(t, { answers: { 'terminal.write': refuse('network') } });
  await failing.tap('ctrl-c');
  assert.equal(failing.notice(), 'Could not reach your PC.');
});

test('a paste over 16 KB is refused in words', async (t) => {
  const w = await open(t);
  const paste = new w.win.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'é'.repeat(9000) } });
  w.field().dispatchEvent(paste);
  assert.equal(paste.defaultPrevented, true);
  assert.equal(w.notice(), 'That is too long for the terminal. At most 16 KB.');
  assert.deepEqual(w.written(), []);
});

test('answers the terminal owes the program are sent, but not again for replayed output of a resumed one', async (t) => {
  const w = await open(t);
  await w.output('ab\x1b[6n');
  assert.deepEqual(w.written(), ['\x1b[1;3R']);
  const again = await open(t, { answers: { 'terminal.open': () => ({ terminal_id: 'rterm_1', from: 0, shell: 'pwsh', resumed: true }) } });
  await again.output('old\x1b[6n');
  assert.deepEqual(again.written(), []);
  await again.output('\x1b[6n');
  assert.equal(again.written().length, 1);
});

test('a PC that does not answer is asked after 1, 2, 4, 8 and then 15 seconds, saying it is reconnecting', async (t) => {
  const w = await open(t);
  const waits = [];
  for (let i = 0; i < 6; i += 1) {
    await w.fail(refusal('network'));
    assert.equal(w.sub(), 'Reconnecting…');
    waits.push(w.timers.at(-1).ms);
    await w.runTimers();
  }
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 15000, 15000]);
  await w.output('back');
  assert.equal(w.sub(), 'Garden · pwsh');
  assert.equal(w.text(), 'back');
});

test('an ended check ends the reading with words and a way to open a new terminal, once', async (t) => {
  const w = await open(t);
  await w.output('kept');
  await w.fail(refusal('check_needed'));
  assert.equal(w.ended(), 'The check has ended, so the terminal was closed.');
  assert.equal(w.text(), 'kept');
  assert.equal(w.field(), null);
  assert.equal(w.asked('terminal.read').length, 2);
  w.key('open').click();
  w.key('open')?.click();
  await settle();
  assert.equal(w.asked('terminal.open').length, 2);
  assert.equal(w.ended(), undefined);
  assert.ok(w.field());
  assert.equal(w.text(), '');
});

test('each way it ends has its line, and the rows stay', async (t) => {
  const cases = [
    ['exit', 0, 'It ended.'], ['exit', 3, 'It ended with code 3.'], ['hour', null, 'The check has ended, so the terminal was closed.'],
    ['idle', null, 'Closed after 10 quiet minutes.'], ['pc', null, 'Closed on your PC.'], ['replaced', null, 'The terminal was closed.'],
  ];
  for (const [ended, code, words] of cases) {
    const w = await open(t);
    await w.output('last', { ended, exit_code: code });
    assert.equal(w.ended(), words, ended);
    assert.equal(w.text(), 'last');
    assert.equal(w.field(), null);
    assert.equal(w.q('.rp-term__keys'), null);
    assert.equal(w.asked('terminal.read').length, 1);
    w.leave();
  }
});

test('a refusal to open is said with Open a terminal under it; a closed check says nothing', async (t) => {
  const cases = [
    [refuse('desktop_only', 'files_off'), 'Turned off on your PC.'], [refuse('not_reachable', 'terminal'), 'Your PC could not start a terminal.'],
    [refuse('rate_limited'), 'Too many requests. Wait a moment and try again.'], [refuse('check_needed'), ''],
  ];
  for (const [answer, words] of cases) {
    const w = await open(t, { answers: { 'terminal.open': answer } });
    assert.equal(w.ended(), words || undefined);
    assert.equal(w.key('open').textContent, 'Open a terminal');
    assert.equal(w.field(), null);
    assert.deepEqual(w.asked('terminal.read'), []);
    w.leave();
  }
});

test('a new size is sent at most once in 250 ms, only when it differs, and never under 5 rows', async (t) => {
  const w = await open(t);
  const resize = async () => { w.win.dispatchEvent(new w.win.Event('resize')); };
  await resize();
  await w.runTimers();
  assert.deepEqual(w.asked('terminal.resize'), []);
  w.size.height = 40;
  await resize();
  w.size.width = 640;
  await resize();
  assert.deepEqual(w.timers.filter((timer) => timer.fn).map((timer) => timer.ms), [250]);
  await w.runTimers();
  assert.deepEqual(w.asked('terminal.resize'), [{ terminal_id: 'rterm_1', cols: 80, rows: 5 }]);
});

test('a hidden page stops asking and goes on when seen again; dropped output is said', async (t) => {
  const w = await open(t);
  await w.see('hidden');
  await w.output('first');
  assert.equal(w.asked('terminal.read').length, 1);
  await w.see('visible');
  assert.equal(w.asked('terminal.read').length, 2);
  assert.equal(w.text(), 'first');
  await w.output('second', { missed: true });
  assert.equal(w.text(), 'second');
  assert.equal(w.notice(), 'Earlier output was dropped.');
});

test('text a person is selecting is not repainted until the selection goes', async (t) => {
  const w = await open(t);
  await w.output('pick me');
  const selection = w.win.getSelection();
  selection.selectAllChildren(w.all('.rp-term__row')[0]);
  await w.output('\x1b[2J\x1b[Hgone');
  assert.equal(w.rows()[0].trimEnd(), 'pick me');
  selection.removeAllRanges();
  w.doc.dispatchEvent(new w.win.Event('selectionchange'));
  await settle();
  assert.equal(w.rows()[0].trimEnd(), 'gone');
});

test('the more sheet copies all, clears the screen and closes the terminal once', async (t) => {
  const w = await open(t);
  await w.output(`${'x'.repeat(45)}\r\ntwo\r\n$ `);
  await w.more();
  assert.match(w.q('[data-role="sheet"]').textContent, /What you type is shown here\./);
  assert.match(w.q('[data-role="sheet"]').textContent, /stays open when you leave/);
  await w.tap('copy');
  assert.deepEqual(w.copied, [`${'x'.repeat(45)}\ntwo\n$`]);
  await w.more();
  await w.tap('clear');
  assert.equal(w.text(), '$');
  assert.deepEqual(w.written(), []);
  await w.more();
  w.key('close').click();
  w.key('close').click();
  await settle();
  assert.deepEqual(w.asked('terminal.close'), [{ terminal_id: 'rterm_1' }]);
  assert.equal(w.ended(), 'The terminal was closed.');
});

test('a refused close keeps the sheet and says why; leaving never closes the terminal or reads on', async (t) => {
  const w = await open(t, { answers: { 'terminal.close': refuse('network') } });
  await w.more();
  await w.tap('close');
  assert.equal(w.q('[data-role="sheet"] [data-role="notice"]').textContent, 'Could not reach your PC.');
  assert.ok(w.field());
  w.leave();
  await w.output('late');
  assert.equal(w.asked('terminal.read').length, 1);
  assert.equal(w.asked('terminal.close').length, 1);
});
