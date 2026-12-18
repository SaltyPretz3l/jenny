'use strict';

// new-test-file: renderer-team-turn-pop.test.js is at 573 lines. Team review fixes, Part III performance 2: the popover patches
// the sanitized fragment itself (no serialize and second parse) and a streaming tick sweeps only the rows that changed.

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const pop = require('../renderer/team/renderer-team-turn-pop');
const { escapeHtml } = require('../shared/string-utils');

const { toLocalMessages, liveMessage, turnBodyHtml, createTurnPop } = pop;

const TURN = 'turn-1';
const KEY = 'team-proj-1-conv-1';
const markdown = (text) => '<p>' + escapeHtml(String(text || '')) + '</p>';

function hostTurn() {
  return [
    { id: 'u1', role: 'user', content: 'Check the meta description in index.html', author: { kind: 'member', member_id: 'm1' }, turn_id: TURN, timestamp: '2026-11-16T09:31:00.000Z', status: 'complete' },
    { id: 'a1', role: 'assistant', content: '', status: 'complete', turn_id: TURN, reasoning: { source: 'provider', entries: [{ id: 'r1', text: 'Reading what the hero line promises first' }] } },
    { id: 't1', role: 'assistant', kind: 'tool_use', content: 'read_file', status: 'complete', turn_id: TURN, tool_call: { call_id: 'c1', tool_name: 'read_file', input_json: '{"path":"index.html"}', status: 'completed' } },
    { id: 't2', role: 'tool', kind: 'tool_result', content: '', status: 'complete', turn_id: TURN, tool_result: { call_id: 'c1', tool_name: 'read_file', output_text: '<meta name="description" content="Acme">', is_error: false, duration_ms: 400, metadata: { path: 'C:/x' } } },
    { id: 't3', role: 'assistant', kind: 'tool_use', content: 'read_file', status: 'complete', turn_id: TURN, tool_call: { call_id: 'c2', tool_name: 'read_file', input_json: '{"path":"site/app.js"}', status: 'completed' } },
    { id: 't4', role: 'tool', kind: 'tool_result', content: '', status: 'complete', turn_id: TURN, tool_result: { call_id: 'c2', tool_name: 'read_file', output_text: 'const a = 1;', is_error: false, duration_ms: 90, metadata: { path: 'C:/y' } } },
  ];
}
const model = (messages, extra = {}) => ({ turnId: TURN, title: 'Jenny’s work', sub: 'Brendan’s turn', live: false, canStop: false, canPrev: false, canNext: false, messages, extraHtml: '', note: '', ...extra });
function mount(paths) {
  const window = new JSDOM('<!doctype html><body><div id="host"></div></body>').window;
  const doc = window.document;
  const host = doc.getElementById('host');
  return { doc, host, p: createTurnPop({ host, doc, markdown, sessionKey: KEY, paths }) };
}

test('the popover body is the same DOM the string path gives for the same turn', () => {
  const messages = toLocalMessages(hostTurn());
  const { host, doc, p } = mount();
  p.render(model(messages));
  const expected = doc.createElement('div');
  expected.innerHTML = turnBodyHtml({ messages, markdown, doc, sessionKey: KEY, turnId: TURN });
  const scroll = host.querySelector('.team-turn-pop__scroll');
  assert.ok(scroll.querySelector('.tool-call-row'), 'the chain drew the turn');
  assert.equal(scroll.innerHTML, expected.innerHTML);
});

test('a streaming tick sweeps only the live row: the rows that did not change are not walked again, and still draw the same', () => {
  let walked = 0;
  const paths = { enabled: () => true, adopt: () => { walked += 1; return false; } };
  const { host, p } = mount(paths);
  const base = toLocalMessages(hostTurn());
  const live = (text) => liveMessage({ stream: { id: 's1', text, reasoning: [] }, turnId: TURN, model: 'qwen3:30b' });
  p.render(model([...base, live('Writing')], { live: true }));
  const first = walked;
  const toolRow = host.querySelector('.chat-row[data-row-kind="tool_call"]');
  assert.ok(first > 0 && toolRow, 'the first draw walks every row');
  walked = 0;
  p.render(model([...base, live('Writing the description now')], { live: true }));
  assert.ok(walked > 0, 'the live row is walked');
  assert.ok(walked * 2 < first, 'but far fewer elements than the whole body (' + walked + ' of ' + first + ')');
  assert.match(host.querySelector('[data-streaming-row="true"]').textContent, /Writing the description now/, 'the live text is the new one');
  assert.equal(host.querySelector('.chat-row[data-row-kind="tool_call"]'), toolRow, 'the settled rows keep their nodes');
  assert.equal(host.querySelectorAll('.tool-call-row').length, 2, 'and none is drawn twice');
});

test('untrusted-compact suppresses python_execute figure actions and file:// images on expand', () => {
  const { host, p } = mount();
  const messages = toLocalMessages([
    { id: 'u1', role: 'user', content: 'Plot a chart', turn_id: TURN, status: 'complete' },
    { id: 'tp1', role: 'assistant', kind: 'tool_use', content: 'python_execute', status: 'complete', turn_id: TURN,
      tool_call: { call_id: 'py1', tool_name: 'python_execute', input_json: '{"code":"plot()"}', status: 'completed' } },
    { id: 'tp2', role: 'tool', kind: 'tool_result', content: '', status: 'complete', turn_id: TURN,
      tool_result: { call_id: 'py1', tool_name: 'python_execute', is_error: false, duration_ms: 100,
        output_text: JSON.stringify({ stdout: 'done', images: [{ path: 'C:/tmp/secret.png', mime: 'image/png' }] }) } },
  ]);
  p.render(model(messages));
  host.querySelector('[data-tool-row-toggle]').click();
  assert.equal(host.querySelector('.inv-artifact-figure'), null);
  assert.equal(host.querySelector('[data-inv-artifact-action]'), null);
  assert.equal(host.querySelector('img'), null);
  const hasInvAttr = [...host.querySelectorAll('*')].some((el) => [...el.attributes].some((a) => a.name.startsWith('data-inv-')));
  assert.equal(hasInvAttr, false);
});

test('row 145 C8: each skipped protected path of a command is listed in the panel as text, under its step', () => {
  const { createExecLive } = require('../renderer/team/renderer-team-exec-live');
  const exec = createExecLive();
  const { host, p } = mount();
  const hostile = '<img src=x onerror=alert(1)>.env';
  const messages = toLocalMessages([
    { id: 'u1', role: 'user', content: 'Sync it', turn_id: TURN, status: 'complete' },
    { id: 'tc1', role: 'assistant', kind: 'tool_use', content: 'run_command', status: 'complete', turn_id: TURN,
      tool_call: { call_id: 'rc1', tool_name: 'run_command', input_json: '{"command":"npm run build"}', status: 'completed' } },
    { id: 'tc2', role: 'tool', kind: 'tool_result', content: '', status: 'complete', turn_id: TURN,
      tool_result: { call_id: 'rc1', tool_name: 'run_command', is_error: false, duration_ms: 100, output_text: '{"stdout":"ok","stderr":"","exit_code":0}',
        metadata: { exit_code: 0, workspace: 'synced', changed_files: 1, skipped_protected: ['.env', hostile] } } },
  ]);
  const draw = () => p.render(model(messages, { decorate: (el) => exec.decorate(el, messages) }));
  draw();
  const lines = [...host.querySelectorAll('.team-pop-skipped')];
  assert.deepEqual(lines.map((el) => el.textContent), ['Skipped protected path: .env', 'Skipped protected path: ' + hostile]);
  assert.equal(host.querySelector('.team-pop-skipped img'), null, 'text, never markup');
  assert.equal(lines[0].closest('.tool-call-row').getAttribute('data-tool-call-id'), 'rc1', 'under its own step');
  draw();
  assert.equal(host.querySelectorAll('.team-pop-skipped').length, 2, 'a second draw adds none');
});

// Row 249 review wave 4: with Details open, a stream tick normalizes the tail and no settled message.
test('wave 4: a tick that changes only the tail normalizes only the tail; a message with no memo hit is normalized alone', () => {
  const real = require('../renderer/chat/chat-message-utils').normalizeChatMessages;
  let normalized = 0;
  const deps = { normalizeChatMessages: (list, options) => { normalized += list.length; return real(list, options); } };
  const host = new JSDOM('<!doctype html><body><div id="host"></div></body>').window.document.getElementById('host');
  const p = createTurnPop({ host, doc: host.ownerDocument, markdown, sessionKey: KEY, deps });
  const base = toLocalMessages(hostTurn());
  const live = (text) => liveMessage({ stream: { id: 's1', text, reasoning: [] }, turnId: TURN, model: 'qwen3:30b' });
  p.render(model([...base, live('Writing')], { live: true }));
  assert.equal(normalized, base.length + 1, 'the first draw normalizes every message');
  normalized = 0;
  p.render(model([...base, live('Writing the description')], { live: true }));
  assert.equal(normalized, 1, 'the tick normalizes the tail only');
  assert.match(host.querySelector('[data-streaming-row="true"]').textContent, /Writing the description/);
  assert.equal(host.querySelectorAll('.tool-call-row').length, 2, 'the settled rows are still drawn');
  // One message at a time gives the ids the whole list gives: the adapter always sets an id, so no fallback index is involved.
  assert.equal(base.every((m) => typeof m.id === 'string' && m.id), true);
  assert.deepEqual(base.map((m) => real([{ ...m, turn_id: TURN }])[0].id), real(base.map((m) => ({ ...m, turn_id: TURN }))).map((m) => m.id));
});

test('wave 4: a live turn\'s settled rows are drawn again only when their own messages changed', () => {
  const { countDetailRegistrations } = require('./helpers/team-turn-fixtures');
  const { host, p } = mount();
  const base = toLocalMessages(hostTurn());
  const draw = (messages) => countDetailRegistrations(() => p.render(model(messages, { live: true })));
  assert.equal(draw(base), 2, 'the first draw builds both tool rows');
  assert.equal(draw([...base]), 0, 'the same messages build nothing');
  // The second result is saved again with other words (a new local object under the same id): only its row is built again.
  const changed = base.map((m) => (m.id === 't4' ? { ...m, tool_result: { ...m.tool_result, output_text: 'const a = 2;' } } : m));
  assert.equal(draw(changed), 1, 'one row');
  assert.equal(host.querySelectorAll('.tool-call-row').length, 2);
});

// ------------------------------------------------------------ Slice 3B: diff toggle, safe copy button, row contextmenu

test('Work panel wires [data-file-diff-toggle] clicks to rendererFileDiffBindings.toggleFileDiff', (t) => {
  const fileDiffBindings = require('../renderer/chat/renderer-file-diff-bindings');
  fileDiffBindings.disposeFileDiffBindings();
  t.after(() => fileDiffBindings.disposeFileDiffBindings());
  const { host, p } = mount();
  t.after(() => p.dispose());
  fileDiffBindings.registerFileDiffContext({
    diffId: 'diff:work-1', sessionId: KEY, expanded: false,
    materialize: () => '<div class="diff-line diff-line-add"><span class="diff-content">+hello</span></div>',
  });
  const extraHtml = '<div class="file-diff" data-diff-id="diff:work-1" data-expanded="false">'
    + '<button type="button" data-file-diff-toggle="true" data-diff-id="diff:work-1" aria-expanded="false">a.js</button>'
    + '<div class="file-diff-body" data-file-diff-pending hidden></div></div>';
  p.render(model(toLocalMessages(hostTurn()), { extraHtml }));
  const toggle = host.querySelector('[data-file-diff-toggle]');
  const row = host.querySelector('.file-diff[data-diff-id="diff:work-1"]');
  const body = row.querySelector('.file-diff-body');
  assert.equal(row.dataset.expanded, 'false');
  assert.equal(body.hidden, true);
  toggle.click();
  assert.equal(row.dataset.expanded, 'true');
  assert.equal(body.hidden, false);
  assert.match(body.textContent, /\+hello/);
  toggle.click();
  assert.equal(row.dataset.expanded, 'false');
  assert.equal(body.hidden, true);
});

test('Work panel tool sections expose safe Copy button (no data-inv-*) and right-click context menu on .tool-call-row', async (t) => {
  const copied = [];
  const menus = [];
  const savedMenu = globalThis.inventoryContextMenu;
  const savedPanelMenus = globalThis.rendererTeamPanelMenus;
  globalThis.inventoryContextMenu = { show: (opts) => menus.push(opts) };
  delete globalThis.rendererTeamPanelMenus;
  t.after(() => {
    if (savedMenu === undefined) delete globalThis.inventoryContextMenu; else globalThis.inventoryContextMenu = savedMenu;
    if (savedPanelMenus === undefined) delete globalThis.rendererTeamPanelMenus; else globalThis.rendererTeamPanelMenus = savedPanelMenus;
  });
  const { doc, host, p } = mount();
  t.after(() => p.dispose());
  doc.defaultView.jennyShell = { clipboard: { writeText: (text) => { copied.push(text); return Promise.resolve(); } } };
  p.render(model(toLocalMessages(hostTurn())));
  const toggle = host.querySelector('[data-tool-row-toggle]');
  toggle.click();
  const copyBtn = host.querySelector('[data-tool-detail-copy]');
  assert.ok(copyBtn, 'safe text copy button rendered in untrustedCompact');
  const hasInvAttr = [...host.querySelectorAll('*')].some((el) => [...el.attributes].some((a) => a.name.startsWith('data-inv-')));
  assert.equal(hasInvAttr, false, 'still zero data-inv-* attributes');
  copyBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(copied.length, 1);
  assert.equal(copyBtn.getAttribute('data-copy-status'), 'copied');
  if (copyBtn.__copyResetTimer) doc.defaultView.clearTimeout(copyBtn.__copyResetTimer);

  const row = host.querySelector('.tool-call-row');
  row.dispatchEvent(new doc.defaultView.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 24, clientY: 36 }));
  assert.equal(menus.length, 1);
  assert.ok(menus[0].items.some((i) => i.value === 'copy-output'), 'fallback menu includes Copy output');
  menus[0].items.find((i) => i.value === 'copy-output').action();
  await new Promise((r) => setImmediate(r));
  assert.ok(copied[1].includes('Acme'));

  const delegated = [];
  globalThis.rendererTeamPanelMenus = { openToolRowMenu: (ev, r) => delegated.push([ev.type, r]) };
  row.dispatchEvent(new doc.defaultView.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 12 }));
  assert.deepEqual(delegated, [['contextmenu', row]], 'delegates to rendererTeamPanelMenus.openToolRowMenu when loaded');
});
