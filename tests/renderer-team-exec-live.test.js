'use strict';

// new-test-file: renderer-team-exec-live.js is a new module (row 145, C6 and C7): the live output of a command in a
// Project Chat. The first half reads the module alone; the second mounts the conversation (the live line, its one
// output line, the Stop tooltip, the stopped wording, the Work panel's live pane and its disposal).

const test = require('node:test');
const assert = require('node:assert/strict');

const { createExecLive } = require('../renderer/team/renderer-team-exec-live');
const { S1, DOT, message, approval, snapshot, flush } = require('./helpers/team-project-renderer-host');
const { mount } = require('./helpers/team-conversation-mount');

const chunk = (call_id, seq, text, stream = 'stdout') => ({ call_id, seq, stream, text });

// ------------------------------------------------------------------ the module alone

test('take: chunks join in arrival order across both streams, and the newest non-empty line is the last one', () => {
  const live = createExecLive();
  live.take(chunk('c1', 1, 'PASS a\n'));
  live.take(chunk('c1', 2, 'warn: slow\n\n', 'stderr'));
  live.take(chunk('c1', 3, 'PASS b\n  \n'));
  assert.equal(live.text('c1'), 'PASS a\nwarn: slow\n\nPASS b\n  \n');
  assert.equal(live.lastLine('c1'), 'PASS b');
  assert.equal(live.lastLine('nope'), '');
});

test('take: a line split across two chunks is one line', () => {
  const live = createExecLive();
  live.take(chunk('c1', 1, 'PASS tests/a'));
  live.take(chunk('c1', 2, '.test.js\n'));
  assert.equal(live.lastLine('c1'), 'PASS tests/a.test.js');
});

test('take: a duplicate or out-of-order seq is ignored, and it says whether it changed anything', () => {
  const live = createExecLive();
  assert.equal(live.take(chunk('c1', 2, 'two\n')), true);
  assert.equal(live.take(chunk('c1', 2, 'two again\n')), false, 'a duplicate');
  assert.equal(live.take(chunk('c1', 1, 'one\n')), false, 'late and out of order');
  assert.equal(live.take(chunk('c1', 3, 'three\n')), true);
  assert.equal(live.text('c1'), 'two\nthree\n');
  for (const bad of [null, {}, chunk('', 1, 'x'), chunk('c1', -1, 'x'), chunk('c1', 1.5, 'x'), chunk('c1', 9, 7), chunk(7, 9, 'x')]) assert.equal(live.take(bad), false, JSON.stringify(bad));
});

test('take: past the byte limit the front goes, the cut is remembered, and the newest line stays', () => {
  const live = createExecLive({ limitBytes: 64 });
  for (let i = 1; i <= 20; i += 1) live.take(chunk('c1', i, 'line number ' + i + '\n'));
  assert.ok(Buffer.byteLength(live.text('c1')) <= 64, 'bounded');
  assert.equal(live.cut('c1'), true);
  assert.equal(live.lastLine('c1'), 'line number 20');
  assert.ok(live.text('c1').endsWith('line number 20\n'));
  const small = createExecLive({ limitBytes: 64 });
  small.take(chunk('c2', 1, 'short\n'));
  assert.equal(small.cut('c2'), false, 'nothing cut, nothing said');
  const wide = createExecLive({ limitBytes: 9 });
  wide.take(chunk('c3', 1, 'ééééééé'));
  assert.ok(!wide.text('c3').includes('\uFFFD'), 'a cut never leaves half a character');
});

test('take: the default limit is 256 KB', () => {
  const live = createExecLive();
  const block = 'x'.repeat(1023) + '\n';
  for (let i = 1; i <= 300; i += 1) live.take(chunk('c1', i, block));
  assert.ok(Buffer.byteLength(live.text('c1')) <= 262144);
  assert.equal(live.cut('c1'), true);
});

test('take: at most four calls a conversation; the oldest settled one goes first, else the oldest', () => {
  const live = createExecLive();
  for (const id of ['a', 'b', 'c', 'd']) live.take(chunk(id, 1, id + '\n'));
  live.settle('b');
  live.take(chunk('e', 1, 'e\n'));
  assert.equal(live.has('a'), true, 'a settled call went before the oldest');
  assert.equal(live.text('b'), '');
  live.take(chunk('f', 1, 'f\n'));
  assert.equal(live.has('a'), false, 'then the oldest');
  assert.deepEqual(['c', 'd', 'e', 'f'].map((id) => live.has(id)), [true, true, true, true]);
});

test('settle: drops what was held, and a chunk that comes late does not bring the call back', () => {
  const live = createExecLive();
  live.take(chunk('c1', 1, 'one\n'));
  live.settle('c1');
  assert.deepEqual([live.has('c1'), live.text('c1'), live.lastLine('c1')], [false, '', '']);
  assert.equal(live.take(chunk('c1', 2, 'late\n')), false);
  assert.equal(live.has('c1'), false);
});

test('output is text: escapes, other control characters and markup never become more than text', () => {
  const live = createExecLive();
  live.take(chunk('c1', 1, '\u001b[31mred\u001b[0m \u001b[1;32mgreen\u001b[m\u001b]0;title\u0007 ok\u0000\u0007\u0008\r\n\tindented\n'));
  assert.equal(live.text('c1'), 'red green ok\n\tindented\n');
  live.take(chunk('c1', 2, '<script>window.__pwned = 1</script><img src=x onerror=alert(1)>\n'));
  assert.equal(live.lastLine('c1'), '<script>window.__pwned = 1</script><img src=x onerror=alert(1)>');
});

test('dispose: nothing is held, a pane is taken out of its row, and later output is ignored', () => {
  const live = createExecLive();
  live.take(chunk('c1', 1, 'one\n'));
  live.noteMode('c1', 'copy');
  live.dispose();
  assert.deepEqual([live.size(), live.has('c1'), live.mode('c1')], [0, false, '']);
  assert.equal(live.take(chunk('c1', 2, 'two\n')), false);
});

test('modes: kept per call from an approval, bounded, and unknown when never seen', () => {
  const live = createExecLive();
  live.noteMode('c1', 'copy');
  live.noteMode('c2', 'synced');
  live.noteMode('c3', 'somewhere else');
  assert.deepEqual(['c1', 'c2', 'c3', 'c4'].map((id) => live.mode(id)), ['copy', 'synced', '', '']);
});

// ------------------------------------------------------------------ the conversation

const T = 'turn_run';
const CALL = 'call_run';
const RUN = { call_id: CALL, tool_name: 'run_command', input_json: JSON.stringify({ command: 'npm test' }), status: 'running' };
const ask = (by = DOT) => message('u1', 'user', 'Run the tests', { author: { kind: 'member', member_id: by }, turn_id: T });
const useMsg = (tool, over = {}) => message('t1', 'assistant', tool.tool_name, { kind: 'tool_use', turn_id: T, tool_call: tool, ...over });
const resultMsg = (output, over = {}) => message('t2', 'tool', '', { kind: 'tool_result', turn_id: T,
  tool_result: { call_id: CALL, tool_name: 'run_command', output_text: output, is_error: false, duration_ms: 900, ...over } });
const active = { stream_id: 'stream_1', turn_id: T, user_message_id: 'u1', status: 'running' };
const EXEC = { cwd: '', mode: 'copy', limit_seconds: 120, protected_paths: [] };

const stream = (m, type, extra = {}) => m.event('chat_stream', { stream_id: 'stream_1', event: { type, ...extra } });
const out = (m, seq, text, call = CALL) => m.event('team_exec_output', { call_id: call, seq, stream: 'stdout', text });
const paint = (m) => { m.advance(100); m.frame(); };
const live = (m) => m.q('[data-conv-region="live"]');
const label = (m) => (live(m).querySelector('.team-live-line__label') || { textContent: '' }).textContent;
const stopBtn = (m) => live(m).querySelector('[data-project-action="stop"]');
const click = (m, el) => el.dispatchEvent(new m.window.MouseEvent('click', { bubbles: true, cancelable: true }));

async function running(t, { tool = RUN, pending = [], messages = [ask(), useMsg(tool)] } = {}) {
  const m = mount(t, { open: { ok: true, snapshot: snapshot({ messages, active_turn: active, pending_approvals: pending }) } });
  await flush();
  stream(m, 'started');
  stream(m, 'tool_use', { call_id: tool.call_id, tool_name: tool.tool_name });
  m.frame();
  return m;
}

test('the live line says what runs, with the mode only when the approval said it', async (t) => {
  const m = await running(t);
  assert.equal(label(m), 'Running npm test', 'no mode known: no suffix');
  const copy = await running(t, { pending: [approval({ tool_name: 'run_command', call_id: CALL, exec: EXEC })] });
  // The approval is answered: the snapshot no longer holds it, and the turn goes on running.
  copy.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [ask(), useMsg(RUN)], active_turn: active, pending_approvals: [] }) });
  copy.frame();
  assert.equal(label(copy), 'Running npm test · isolated copy');
  const synced = await running(t, { pending: [approval({ tool_name: 'run_command', call_id: CALL, exec: { ...EXEC, mode: 'synced' } })] });
  synced.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [ask(), useMsg(RUN)], active_turn: active, pending_approvals: [] }) });
  synced.frame();
  assert.equal(label(synced), 'Running npm test · synced');
});

test('a command shows as one line of text, whatever it holds', async (t) => {
  const tool = { ...RUN, input_json: JSON.stringify({ command: 'echo "<b>hi</b>"\nnpm   test' }) };
  const m = await running(t, { tool });
  assert.equal(label(m), 'Running echo "<b>hi</b>" npm test');
  assert.equal(live(m).querySelector('.team-live-line__label b'), null);
});

test('Stop says the command is ended and its box cleaned up only while a command runs', async (t) => {
  const m = await running(t);
  assert.equal(stopBtn(m).getAttribute('title'), 'Stop this turn. The command is ended and its box is cleaned up.');
  const other = await running(t, { tool: { call_id: 'call_read', tool_name: 'read_file', input_json: '{"path":"a.js"}', status: 'running' } });
  assert.equal(stopBtn(other).getAttribute('title'), 'Stop this turn');
});

test('the output line appears with the first chunk, is replaced in place, and never stands for another tool', async (t) => {
  const m = await running(t);
  assert.equal(live(m).querySelector('.team-live-out'), null, 'no output yet: no element');
  out(m, 1, 'PASS tests/a.test.js\n');
  paint(m);
  const line = live(m).querySelector('.team-live-out');
  assert.equal(line.textContent, 'PASS tests/a.test.js');
  assert.ok(line.previousElementSibling.classList.contains('team-turn-line--live'), 'directly under the compact live heading');
  out(m, 2, '<b>PASS</b> tests/b.test.js\n');
  paint(m);
  const again = live(m).querySelectorAll('.team-live-out');
  assert.equal(again.length, 1, 'one element');
  assert.equal(again[0], line, 'the same element, new words');
  assert.equal(again[0].textContent, '<b>PASS</b> tests/b.test.js');
  assert.equal(again[0].querySelector('b'), null, 'text, not markup');
  const other = await running(t, { tool: { call_id: 'call_read', tool_name: 'read_file', input_json: '{"path":"a.js"}', status: 'running' } });
  out(other, 1, 'stray\n', 'call_read');
  paint(other);
  assert.equal(live(other).querySelector('.team-live-out'), null, 'a read does not show a command line');
});

test('output many times a second draws once a window, not once a chunk', async (t) => {
  const m = await running(t);
  paint(m);
  m.renders.live = 0;
  for (let i = 1; i <= 30; i += 1) out(m, i, 'line ' + i + '\n');
  assert.equal(m.renders.live, 0, 'nothing drawn per chunk');
  paint(m);
  assert.equal(m.renders.live, 1);
  assert.equal(live(m).querySelector('.team-live-out').textContent, 'line 30');
});

test('after Stop the line says who stopped it and what', async (t) => {
  const m = await running(t);
  out(m, 1, 'PASS a\n');
  paint(m);
  click(m, stopBtn(m));
  assert.equal(m.sent('conversationCancel').length, 1, 'the existing Stop');
  stream(m, 'cancelled');
  m.frame();
  assert.equal(label(m), 'Stopped by you · npm test');
  assert.equal(live(m).querySelector('.team-live-line').dataset.state, 'stopped');
  assert.ok(live(m).querySelector('.status-dot--muted'));
});

test('a stop that this window did not press still says what was stopped, without a name it was never told', async (t) => {
  const m = await running(t);
  stream(m, 'cancelled');
  m.frame();
  assert.equal(label(m), 'Stopped · npm test');
});

// ------------------------------------------------------------------ the Work panel

const details = (m) => live(m).querySelector('.team-steps__more');
const pop = (m) => m.q('[id$="teamTurnPop"]');
const pane = (m) => pop(m).querySelector('.tool-live-output');
const paneText = (m) => (pane(m).querySelector('.tool-live-output-text') || {}).textContent;

test('the panel opens the running command with its live output, and follows new output', async (t) => {
  const m = await running(t);
  out(m, 1, 'PASS a\nPASS b\n');
  paint(m);
  click(m, details(m));
  const row = pop(m).querySelector('.tool-call-row[data-tool-call-id="' + CALL + '"]');
  assert.equal(row.getAttribute('data-expanded'), 'true', 'the command row is open');
  assert.match(row.textContent, /npm test/, 'with the command');
  assert.equal(paneText(m), 'PASS a\nPASS b\n', 'a viewer who opens the panel mid-run sees what came so far');
  out(m, 2, 'PASS c\n');
  paint(m);
  assert.equal(pop(m).querySelectorAll('.tool-live-output').length, 1, 'one pane');
  assert.equal(paneText(m), 'PASS a\nPASS b\nPASS c\n');
});

test('the panel pane holds output as text only', async (t) => {
  const m = await running(t);
  out(m, 1, '<script>window.__pwned = 1</script><img src=x onerror=alert(1)>\n');
  paint(m);
  click(m, details(m));
  assert.equal(pane(m).querySelector('script, img'), null);
  assert.match(paneText(m), /<script>window.__pwned = 1<\/script>/);
  assert.equal(m.window.__pwned, undefined);
});

test('past the limit the pane ends with the cut line', async (t) => {
  const m = await running(t);
  const block = 'x'.repeat(1023) + '\n';
  for (let i = 1; i <= 300; i += 1) out(m, i, block);
  paint(m);
  click(m, details(m));
  const note = pane(m).querySelector('.tool-live-output-truncation');
  assert.equal(note.classList.contains('hidden'), false);
  assert.equal(note.textContent, 'Output was cut at 256 KB.');
});

test('when the result lands the row is drawn from it, with the lines the live view never got', async (t) => {
  const m = await running(t);
  out(m, 1, 'PASS a\n');
  paint(m);
  click(m, details(m));
  assert.ok(pane(m), 'live while it runs');
  stream(m, 'tool_result', { call_id: CALL, tool_name: 'run_command', status: 'ok' });
  const saved = JSON.stringify({ stdout: 'PASS a\nPASS b\nlast line only the result has\n', stderr: '', exit_code: 0 });
  m.conv.push({ kind: 'snapshot', session_id: S1, snapshot: snapshot({ messages: [ask(), useMsg({ ...RUN, status: 'completed' }), resultMsg(saved, { metadata: { exit_code: 0, workspace: 'disposable_copy' } })], active_turn: active }) });
  m.frame();
  paint(m);
  assert.equal(pane(m), null, 'the live pane is gone');
  assert.match(pop(m).textContent, /last line only the result has/, 'the saved result is the truth');
  out(m, 2, 'late\n');
  paint(m);
  assert.equal(pane(m), null, 'a chunk that comes late does not bring it back');
});

test('the output listener goes with the conversation', async (t) => {
  const m = await running(t);
  out(m, 1, 'PASS a\n');
  assert.equal(m.conv.resources().frame, true, 'a paint waits for the window');
  m.conv.dispose();
  assert.equal(m.timers.size, 0, 'no paint waits');
  assert.equal(m.frames.size, 0);
  assert.doesNotThrow(() => out(m, 2, 'after\n'));
  assert.equal(m.timers.size, 0, 'and none is armed by output that comes after');
  assert.equal(m.conv.resources().frame, false);
});

// ------------------------------------------------------------------ Slice 3B: Copy output button & right-click menu

test('live output pane renders Copy output button with Copied feedback and clears its timer on dispose', async (t) => {
  const m = await running(t);
  const copied = [];
  m.window.jennyShell = { clipboard: { writeText: (text) => { copied.push(text); return Promise.resolve(); } } };
  out(m, 1, 'PASS a\nPASS b\n');
  paint(m);
  click(m, details(m));
  const btn = pane(m).querySelector('[data-live-output-action="copy"]');
  assert.ok(btn, 'inline Copy output button renders');
  assert.equal(btn.textContent.trim(), 'Copy output');
  click(m, btn);
  await flush();
  assert.deepEqual(copied, ['PASS a\nPASS b\n']);
  assert.equal(btn.textContent, 'Copied');
  assert.equal(btn.getAttribute('data-copy-status'), 'copied');
  m.conv.dispose();
  assert.equal(m.timers.size, 0, 'dispose clears the Copied feedback timer');
});

test('right-clicking live output opens inventoryContextMenu with Copy selection, Copy output, and Copy command', async (t) => {
  const menus = [];
  const copied = [];
  const savedMenu = globalThis.inventoryContextMenu;
  globalThis.inventoryContextMenu = { show: (opts) => menus.push(opts) };
  t.after(() => { if (savedMenu === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = savedMenu; });
  const m = await running(t);
  m.window.jennyShell = { clipboard: { writeText: (text) => { copied.push(text); return Promise.resolve(); } } };
  out(m, 1, 'PASS a\nPASS b\n');
  paint(m);
  click(m, details(m));
  const pre = pane(m).querySelector('.tool-live-output-text');
  pre.dispatchEvent(new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }));
  assert.equal(menus.length, 1);
  assert.deepEqual(menus[0].items.map((i) => i.value), ['copy-output', 'copy-command']);
  menus[0].items.find((i) => i.value === 'copy-command').action();
  await flush();
  assert.equal(copied[0], 'npm test');
  menus[0].items.find((i) => i.value === 'copy-output').action();
  await flush();
  assert.equal(copied[1], 'PASS a\nPASS b\n');

  const range = m.window.document.createRange();
  range.selectNodeContents(pre.firstChild);
  const sel = m.window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  pre.dispatchEvent(new m.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 35, clientY: 45 }));
  assert.equal(menus.length, 2);
  assert.deepEqual(menus[1].items.map((i) => i.value), ['copy-selection', 'copy-output', 'copy-command']);
  menus[1].items.find((i) => i.value === 'copy-selection').action();
  await flush();
  assert.equal(copied[2], 'PASS a\nPASS b');
  m.conv.dispose();
  assert.equal(m.timers.size, 0);
});
