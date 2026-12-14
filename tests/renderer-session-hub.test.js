'use strict';

// new-test-file: the Session hub's own controls (Project, Run mode, Summarize, the Context table, attention) are a new surface and
// tests/renderer-session-rail.test.js is already near the 600-line cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const segmented = require('../renderer/inventory/segmented-control.js');
const contextPreview = require('../renderer/chat/renderer-context-preview.js');
const { flush, createBridge, createFixture, summaryFor, wrapper } = require('./helpers/session-rail-fixture.js');

const SID = 'sess_pane1';
// A nested breakdown that adds up to `used` (row 206 C24), with the given system tools.
const DETAIL = (used, tools = [{ id: 'read_file', name: 'read_file', tokens: 300 }], memory = null) => ({ version: 1, categories: [
  { key: 'messages', tokens: used - 1700 - (memory ? 100 : 0) }, { key: 'system_tools', tokens: 500, items: tools }, { key: 'mcp_tools', tokens: 0, items: [] },
  { key: 'system_prompt', tokens: 1000 }, { key: 'instructions', tokens: 200, items: [{ id: 'workspace_instructions', name: 'agentj.md', tokens: 200 }] },
  ...(memory ? [{ key: 'memory', tokens: 100, items: memory }] : []), { key: 'skills', tokens: 0, items: [] }],
  not_loaded_tools: { tokens: 0, items: [] } });
const NEXT_SEND = (used, extra = {}) => wrapper({ scope: 'next_send', measurement: 'estimated', used_tokens: used, capacity_tokens: 32000, compact_at_tokens: 24000, available_tokens: 32000 - used,
  breakdown: { messages: Math.max(0, used - 1700), system_prompt: 1000, tools: 500, instructions: 200, skills: 0, other: 0 }, ...extra });

/* One rail of "pane 1" (its session is not the app's current one) with every seam faked and recorded. */
async function hub({ summary = {}, mount = {}, environment = {}, contextOpen = true } = {}) {
  // Context defaults to collapsed (2026-12-14 spec); these hub tests exercise the open body, so the
  // fixture persists the explicit open choice (the same thing a click on the head writes).
  const calls = { move: [], run: [], compact: [], settings: [], files: [], composerClicks: 0 };
  const env = { project_id: 'p1', project_name: 'jenny', workspace_id: 'w1', display_path: 'G:\\work\\jenny', branch: 'main', worktree_id: null, execution_environment: 'local', run_mode: 'ask', ...environment };
  const bridge = createBridge({ respond: ({ session_id }) => ({ schema_version: 1, ok: true, summary: summaryFor(session_id, { environment: wrapper(env), ...summary }), workspace_view: bridge.view, coordination_revision: 0 }) });
  if (contextOpen) bridge.view = { ...bridge.view, disclosures: { context: true } };
  const state = { streaming: false, messageCount: 12, runMode: 'ask' };
  const options = {
    getProjectSwitcher: () => Promise.resolve({ openMoveMenu: (anchor, ids, opts) => { calls.move.push({ anchor, ids, opts }); return Promise.resolve(null); } }),
    getRunModeControl: () => ({ currentRunMode: () => state.runMode, setRunMode: (mode, opts) => { calls.run.push([mode, opts]); return Promise.resolve(true); } }),
    getCompactionCoordinator: () => ({ invoke: (id, opts) => { calls.compact.push([id, opts]); return Promise.resolve({ accepted: true }); }, isPending: () => false }),
    openSettings: (section, opts) => calls.settings.push([section, opts]),
    isStreaming: () => state.streaming, getMessageCount: () => state.messageCount, getMemoryOn: () => true,
    ...mount,
  };
  const f = createFixture({ sessionId: SID, bridge, mountOptions: options });
  segmented.initSegmentedHandlers(f.doc);
  f.doc.getElementById('other').addEventListener('click', () => { calls.composerClicks += 1; });
  f.window.addEventListener('ide:open-file-at-line', (event) => calls.files.push(event.detail));
  await flush();
  return Object.assign(f, { calls, hubState: state, repaint: async () => { f.api.refresh(); await flush(); },
    body: (key) => f.section(key).querySelector('[data-rail-body]'), q: (selector) => f.rail().querySelector(selector) });
}

test('Run mode: a click on a segment calls setRunMode with the rail\u2019s own session (a rail of pane 1), and clicks no composer control', async (t) => {
  const f = await hub();
  t.after(() => { f.api.dispose(); f.window.close(); });
  const group = f.q('[data-rail-runmode]');
  assert.deepEqual([...group.querySelectorAll('[role="radio"]')].map((node) => [node.textContent, node.getAttribute('aria-checked')]), [['Ask', 'true'], ['Auto', 'false'], ['Plan', 'false']]);
  f.q('[data-rail-runmode] [data-value="plan"]').click();
  await flush();
  assert.deepEqual(f.calls.run, [['plan', { source: 'session_hub', sessionId: SID }]]);
  assert.equal(f.calls.composerClicks, 0);
  assert.deepEqual(f.detail.calls, [], 'no composer popover was asked for');
});

test('Run mode: while full auto is armed the row is a Full auto pill with Turn off, which uses the control\u2019s own way back to Auto', async (t) => {
  const f = await hub({ mount: { isFullAuto: () => true } });
  t.after(() => { f.api.dispose(); f.window.close(); });
  assert.equal(f.q('[data-rail-runmode]'), null);
  assert.match(f.q('.session-hub-pill').textContent, /Full auto/);
  f.q('[data-rail-fullauto-off]').click();
  await flush();
  assert.deepEqual(f.calls.run, [['auto', { source: 'session_hub', sessionId: SID }]]);
});

test('Project: the button shows the name and opens the move menu on itself for this rail\u2019s session', async (t) => {
  const f = await hub();
  t.after(() => { f.api.dispose(); f.window.close(); });
  const button = f.q('[data-rail-project]');
  assert.match(button.textContent, /jenny/);
  button.click();
  await flush();
  assert.equal(f.calls.move.length, 1);
  assert.equal(f.calls.move[0].anchor, button, 'the menu opens on the Project row itself');
  assert.deepEqual(f.calls.move[0].ids, [SID]);
  assert.equal(f.calls.move[0].opts.source, 'session_hub');
  assert.equal(typeof f.calls.move[0].opts.onMoved, 'function');
  assert.equal(f.calls.composerClicks, 0);
  const before = f.bridge.summaryCalls.length;
  f.calls.move[0].opts.onMoved({ moved: [SID] });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(f.bridge.summaryCalls.length, before + 1, 'a move refreshes the summary');
});

test('Summarize: the button ends the auto-compact line and calls the coordinator for this session', async (t) => {
  const f = await hub();
  t.after(() => { f.api.dispose(); f.window.close(); });
  assert.match(f.body('context').textContent, /64% used\s*20\.5k \/ 32k/);
  assert.equal(f.value('context'), '64%');
  assert.equal(f.q('[data-rail-summarize]').closest('.session-context-auto') !== null, true);
  assert.equal(f.q('.session-context-meter .session-context-bar') !== null, true, 'the bar the ring popover shares');
  f.q('[data-rail-summarize]').click();
  await flush();
  assert.deepEqual(f.calls.compact, [[SID, { source: 'session_hub' }]]);
  assert.equal(f.calls.composerClicks, 0);
});

test('Context: the head is a percent of the whole window, amber from 75% and red from 95%; the bar marks the auto-compact point', async (t) => {
  const tone = async (used) => {
    const f = await hub({ summary: { context: NEXT_SEND(used) } });
    t.after(() => { f.api.dispose(); f.window.close(); });
    const pct = f.section('context').querySelector('[data-rail-value] .session-context-pct');
    return [f.value('context'), pct.dataset.tone || '', f.section('context').querySelector('.session-context-mini').dataset.tone || ''];
  };
  assert.deepEqual(await tone(23000), ['72%', '', '']);
  assert.deepEqual(await tone(24000), ['75%', 'warn', 'warn'], 'not 100%: the auto-compact point is no longer the target');
  assert.deepEqual(await tone(30400), ['95%', 'danger', 'danger']);
  const f = await hub({ summary: { context: NEXT_SEND(26000) } });
  t.after(() => { f.api.dispose(); f.window.close(); });
  assert.deepEqual([...f.section('context').querySelectorAll('.session-context-bar > span')].map((node) => node.dataset.contextCategory), ['used'], 'no nested breakdown: one fill');
  assert.equal(f.section('context').querySelector('.session-context-marker').style.insetInlineStart, '75%');
});

test('Context: nothing used yet is one quiet line, with no bar and no Summarize', async (t) => {
  const f = await hub({ summary: { context: wrapper({ used_tokens: 0, capacity_tokens: 32000, available_tokens: 32000, measurement: 'actual', scope: 'request' }) } });
  t.after(() => { f.api.dispose(); f.window.close(); });
  assert.equal(f.body('context').textContent.trim(), 'Nothing used yet. It fills as you and Jenny talk.');
  assert.equal(f.q('.session-context-meter'), null);
  assert.equal(f.q('[data-rail-summarize]'), null);
});

test('disabled states: a busy chat, a chat too short to summarize, a missing seam and a hosted chat each say why', async (t) => {
  const f = await hub();
  t.after(() => { f.api.dispose(); f.window.close(); });
  f.hubState.streaming = true;
  await f.repaint();
  assert.equal(f.q('[data-rail-summarize]').disabled, true);
  assert.equal(f.q('[data-rail-summarize]').title, 'Wait for Jenny to finish');
  assert.equal(f.q('[data-rail-project]').disabled, true);
  assert.match(f.q('[data-rail-project]').title, /Wait for this chat to finish/);
  f.q('[data-rail-summarize]').click();
  f.q('[data-rail-project]').click();
  await flush();
  assert.deepEqual([f.calls.compact.length, f.calls.move.length], [0, 0]);
  f.hubState.streaming = false;
  f.hubState.messageCount = 0;
  await f.repaint();
  assert.equal(f.q('[data-rail-summarize]').disabled, true);
  assert.match(f.q('[data-rail-summarize]').title, /too short/);
  assert.equal(f.q('[data-rail-project]').disabled, false);
});

test('disabled states: a seam that is not there leaves a disabled control with a reason, never a missing or inert one', async (t) => {
  const f = await hub({ mount: { getProjectSwitcher: null, getRunModeControl: null, getCompactionCoordinator: null, openSettings: null } });
  t.after(() => { f.api.dispose(); f.window.close(); });
  const project = f.q('[data-rail-project]');
  assert.equal(project.disabled, true);
  assert.match(project.title, /not available/);
  const group = f.q('[data-rail-runmode]');
  assert.equal(group.getAttribute('aria-disabled'), 'true');
  assert.match(group.parentNode.parentNode.title, /not available/);
  assert.equal(f.q('[data-rail-summarize]').disabled, true);
  assert.match(f.q('[data-rail-summarize]').title, /not available/);
});

test('disabled states: a hosted chat keeps Project and Run mode in view, disabled', async (t) => {
  const f = await hub({ environment: { execution_environment: 'hosted' } });
  t.after(() => { f.api.dispose(); f.window.close(); });
  assert.equal(f.q('.session-hub-host').textContent, ' · Hosted');
  assert.match(f.q('.session-hub-host').title, /hosted/);
  assert.equal(f.q('[data-rail-project]').disabled, true);
  assert.equal(f.q('[data-rail-project]').title, 'Not available on a hosted chat.');
  assert.equal(f.q('[data-rail-runmode]').getAttribute('aria-disabled'), 'true');
});

test('Environment: no "Some sources" note, the Local word explains itself, the folder copies and the branch names a worktree', async (t) => {
  let copied = '';
  const f = await hub({ environment: { worktree_id: 'wt_1' } });
  t.after(() => { f.api.dispose(); f.window.close(); });
  Object.defineProperty(f.window.navigator, 'clipboard', { value: { writeText: (text) => { copied = text; return Promise.resolve(); } }, configurable: true });
  assert.doesNotMatch(f.rail().textContent, /Some sources/);
  assert.equal(f.value('this_chat'), '', 'open, the head carries no value and no badge');
  assert.equal(f.section('this_chat').querySelector('.inv-badge'), null);
  assert.match(f.q('[data-row-key="project"]').closest('.session-hub-row').textContent, /^jenny · Local$/);
  assert.match(f.q('.session-hub-host').title, /this computer/);
  assert.match(f.body('this_chat').textContent, /main\s*worktree/);
  const folder = f.q('[data-rail-copy-path]');
  assert.equal(folder.querySelector('.session-rail-folder-name').textContent, 'jenny', 'the folder\u2019s name in normal text');
  assert.equal(folder.querySelector('.session-rail-muted').textContent, ' · G:\\work\\jenny', 'then its full path, muted');
  folder.click();
  assert.equal(copied, 'G:\\work\\jenny');
  assert.doesNotMatch(f.body('this_chat').textContent, /Project/, 'the word Project as a label is gone');
});

test('Environment: the gear opens Settings › Projects; Instructions and memory opens Settings › Context; without the port the gear says why', async (t) => {
  const f = await hub({ summary: { context: NEXT_SEND(5000) } });
  t.after(() => { f.api.dispose(); f.window.close(); });
  const gear = f.q('[data-rail-open-settings="runtime"]');
  assert.deepEqual([gear.getAttribute('aria-label'), gear.title, gear.disabled], ['Project settings', 'Project settings', false]);
  gear.click();
  f.q('[data-row-key="context"]').click();
  assert.deepEqual(f.calls.settings.map(([section]) => section), ['runtime', 'context']);
  assert.equal(f.q('[data-row-key="context"]').textContent.trim(), 'Instructions and memory', 'no counts yet: no value');
  const bare = await hub({ mount: { openSettings: null } });
  t.after(() => { bare.api.dispose(); bare.window.close(); });
  const off = bare.q('[data-rail-open-settings="runtime"]');
  assert.deepEqual([off.disabled, off.title, off.getAttribute('aria-label')], [true, 'Settings is not available here.', 'Project settings']);
  assert.equal(bare.q('[data-row-key="context"]').tagName, 'DIV', 'no seam: a plain row');
});

test('Environment (row 211 D5): with the dialog port, the one row shows both counts and opens the dialog on Instructions; a dialog that cannot open falls back to Settings', async (t) => {
  const opened = [];
  const counts = { instructions: null, memory: null };
  const asked = [];
  let opens = true;
  const f = await hub({ summary: { context: NEXT_SEND(5000) }, mount: {
    openChatDialog: (kind, opts) => { opened.push([kind, opts.sessionId, opts.opener?.getAttribute('data-row-key'), opts.fallbackFocusTo?.getAttribute('data-rail-section')]); return opens; },
    getDialogCount: (kind, _sid, options) => { asked.push(options?.fresh === true); return counts[kind]; },
  } });
  t.after(() => { f.api.dispose(); f.window.close(); });
  assert.equal(f.q('[data-row-key="context"]').textContent.trim(), 'Instructions and memory', 'no count yet: no value');
  counts.instructions = 6;
  counts.memory = 0;
  f.window.dispatchEvent(new f.window.CustomEvent('jenny:chat-dialog-counts', { detail: { sessionId: SID } }));
  await flush();
  assert.match(f.q('[data-row-key="context"]').textContent, /Instructions and memory\s*6 · 0/);
  assert.equal(f.q('[data-row-key="context"]').title, 'Instruction sources: 6 · Memories: 0');
  assert.deepEqual([asked[0], asked[1], asked.at(-1)], [true, true, false], 'the first paint asks for fresh counts, a repaint reads the cached ones');
  f.hubState.messageCount += 2; // a turn ended: a memory it saved shows without opening the dialog
  let seen = asked.length;
  await f.repaint();
  assert.deepEqual(asked.slice(seen, seen + 2), [true, true], 'a change in the chat’s messages reads the counts again');
  seen = asked.length;
  await f.repaint();
  assert.ok(asked.length > seen && asked.slice(seen).every((fresh) => fresh === false), 'an unchanged chat reads the cached ones');
  f.q('[data-row-key="context"]').click();
  assert.deepEqual(opened, [['instructions', SID, 'context', 'this_chat']]);
  assert.deepEqual(f.calls.settings, [], 'an open dialog does not also open Settings');
  opens = false;
  f.q('[data-row-key="context"]').click();
  assert.deepEqual(f.calls.settings.map(([section]) => section), ['context']);
});

test('Environment: a chat with no folder has no Folder or Branch row; no execution word, no host word', async (t) => {
  const f = await hub({ environment: { display_path: null, branch: null, execution_environment: null } });
  t.after(() => { f.api.dispose(); f.window.close(); });
  assert.equal(f.q('[data-rail-copy-path]'), null);
  assert.equal(f.value('this_chat'), '');
  assert.equal(f.q('.session-hub-host'), null);
  assert.equal(f.q('[data-rail-project]') !== null, true);
});

test('markup in a project name, a path, a branch and a tool name is text, never elements', async (t) => {
  const f = await hub({
    environment: { project_name: '<img src=x onerror=alert(1)>', display_path: 'C:\\<b>bold</b>', branch: '<i>b</i>' },
    summary: { context: NEXT_SEND(5000, { breakdown_detail: DETAIL(5000, [{ id: 'x', name: '<u>shot</u>', tokens: 10 }]) }) },
  });
  t.after(() => { f.api.dispose(); f.window.close(); });
  f.q('[data-context-fold="system_tools"]').click();
  await flush();
  const tray = f.rail().querySelector('.session-rail-tray');
  assert.equal(tray.querySelector('img, b, i, u'), null);
  assert.match(tray.textContent, /<img src=x onerror=alert\(1\)>/);
  assert.match(tray.textContent, /<u>shot<\/u>/);
});

test('attention(): warn from 75% of the window, pulse while something runs, else null; one signal per change', async (t) => {
  const rails = require('../renderer/chat/renderer-session-rail.js');
  let running = [];
  const f = await hub({ mount: { getRunningRows: () => running } });
  t.after(() => { f.api.dispose(); f.window.close(); rails.configure({ getRunningRows: null }); contextPreview.resetForTests(); });
  const signals = [];
  f.window.addEventListener('jenny:side-signals-changed', () => signals.push(1));
  assert.deepEqual(f.api.attention(), null);
  assert.equal(rails.attention(SID), null, 'the module-level read finds the hosted rail');
  running = [{ id: 'job:aaaaaaaaaaaa', kind: 'command', label: 'npm test', startedAt: 1000, canStop: true }];
  await f.repaint();
  assert.deepEqual(f.api.attention(), { pulse: true });
  assert.deepEqual(rails.attention(SID), { pulse: true });
  assert.equal(signals.length, 1, 'the change signalled once');
  await f.repaint();
  assert.equal(signals.length, 1, 'no change, no signal');
  f.bridge.getSummary = async (request) => ({ schema_version: 1, ok: true, summary: summaryFor(request.session_id, { context: NEXT_SEND(25000) }), workspace_view: f.bridge.view, coordination_revision: 0 });
  await f.repaint();
  assert.deepEqual(f.api.attention(), { tone: 'warn' }, 'warn wins over pulse');
  assert.equal(signals.length, 2);
  assert.equal(rails.attention('sess_other'), null, 'a rail of another chat is not asked');
});

test('attention(): a Performance module without attention() says nothing; one that answers warn raises the warning', async (t) => {
  const performance = require('../renderer/chat/renderer-session-rail-performance.js');
  const real = performance.createRailPerformance;
  t.after(() => { performance.createRailPerformance = real; });
  const quiet = await hub({ mount: { getRunningRows: () => [] } });
  t.after(() => { quiet.api.dispose(); quiet.window.close(); });
  assert.deepEqual(quiet.api.attention(), null);
  performance.createRailPerformance = (options) => Object.assign(real(options), { attention: () => 'warn' });
  const loud = await hub({ mount: { getRunningRows: () => [] } });
  t.after(() => { loud.api.dispose(); loud.window.close(); });
  assert.deepEqual(loud.api.attention(), { tone: 'warn' });
});

// Final review: while the drawer is closed the rail must not build its view model on every keystroke.
test('a hidden rail builds no view model: typing reads no hub fact, and the icon still follows the Runs list', async (t) => {
  const rails = require('../renderer/chat/renderer-session-rail.js');
  let running = [];
  let reads = 0;
  let rowReads = 0;
  let shown = true;
  const f = await hub({ mount: { getRunningRows: () => { rowReads += 1; return running; }, getMessageCount: () => { reads += 1; return 12; } } });
  rails.configure({ isShown: () => shown });
  t.after(() => { f.api.dispose(); f.window.close(); rails.configure({ isShown: null, getRunningRows: null }); });
  const type = async (text) => {
    f.doc.getElementById('chatInput').value = text;
    f.doc.getElementById('chatInput').dispatchEvent(new f.window.Event('input', { bubbles: true }));
    f.pane.dispatchEvent(new f.window.CustomEvent('composer-state-rendered', { bubbles: true }));
    await flush();
  };
  await type('shown');
  assert.ok(reads > 0, 'a shown rail reads its facts as the draft changes');
  shown = false;
  f.api.syncHost();
  reads = 0;
  rowReads = 0;
  await type('hidden, and typing');
  assert.equal(rowReads, 0, 'and the Runs list is not rebuilt per keystroke either');
  f.api.syncHost();
  assert.equal(reads, 0, 'no view model was built while hidden');
  assert.equal(f.api.attention(), null);
  running = [{ id: 'job:aaaaaaaaaaaa', kind: 'command', label: 'npm test', startedAt: 1000, canStop: true }];
  assert.deepEqual(f.api.attention(), { pulse: true }, 'the icon reads the Runs list live');
  running = [];
  assert.equal(f.api.attention(), null, 'and stops when the run ends');
});

test('Run mode: a chat in Propose shows it as a fourth, selected choice; out of it there are three', async (t) => {
  const f = await hub();
  t.after(() => { f.api.dispose(); f.window.close(); });
  const radios = () => [...f.q('[data-rail-runmode]').querySelectorAll('[role="radio"]')].map((node) => [node.textContent, node.getAttribute('aria-checked')]);
  f.hubState.runMode = 'propose';
  await f.repaint();
  assert.deepEqual(radios(), [['Ask', 'false'], ['Auto', 'false'], ['Plan', 'false'], ['Propose', 'true']]);
  f.q('[data-rail-runmode] [data-value="ask"]').click();
  await flush();
  assert.deepEqual(f.calls.run, [['ask', { source: 'session_hub', sessionId: SID }]], 'and the way out works');
  f.hubState.runMode = 'ask';
  await f.repaint();
  assert.equal(radios().length, 3);
});

test('attention(): a chat switch while the rail is hidden forgets the last chat’s warning', async (t) => {
  const rails = require('../renderer/chat/renderer-session-rail.js');
  let shown = true;
  const f = await hub({ summary: { context: NEXT_SEND(25000) }, mount: { getRunningRows: () => [] } });
  rails.configure({ isShown: () => shown });
  t.after(() => { f.api.dispose(); f.window.close(); rails.configure({ isShown: null, getRunningRows: null }); contextPreview.resetForTests(); });
  await f.repaint();
  assert.deepEqual(f.api.attention(), { tone: 'warn' }, 'the first chat is past 75% of its window');
  shown = false;
  f.api.syncHost();
  assert.deepEqual(f.api.attention(), { tone: 'warn' }, 'hidden, its own warning stands');
  f.changeSession('sess_fresh');
  await flush();
  assert.equal(f.api.getSessionId(), 'sess_fresh');
  assert.equal(f.api.attention(), null, 'the fresh chat does not wear the last chat’s amber dot');
});

test('Context table (row 206 C25): one row per category, and a repaint keeps an open row and the focus on its button', async (t) => {
  const f = await hub({ summary: { context: NEXT_SEND(14000, { breakdown_detail: DETAIL(14000), auto_compact_ratio: 0.75 }) } });
  t.after(() => { f.api.dispose(); f.window.close(); });
  const rows = [...f.body('context').querySelectorAll('.session-context-table > .session-context-row')].map((node) => node.dataset.rowKey);
  assert.deepEqual(rows, ['context:row:messages', 'context:row:system_tools', 'context:row:system_prompt', 'context:row:instructions', 'context:row:buffer', 'context:row:free'], 'a category with no tokens (Skills) draws no row');
  const fold = f.q('[data-context-fold="system_tools"]');
  fold.focus();
  fold.click();
  await flush();
  assert.equal(f.q('[data-context-fold="system_tools"]').getAttribute('aria-expanded'), 'true');
  await f.repaint();
  const again = f.q('[data-context-fold="system_tools"]');
  assert.equal(again.getAttribute('aria-expanded'), 'true', 'a repaint keeps the open row');
  assert.match(f.doc.getElementById(again.getAttribute('aria-controls')).textContent, /read_file/);
  assert.equal(f.doc.activeElement, again, 'nothing moved the focus away');
  const input = f.doc.getElementById('chatInput');
  input.value = 'a'.repeat(400);
  input.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  assert.match(f.q('[data-row-key="context:row:draft"]').textContent, /Since last update100/, 'the draft is its own row');
  assert.match(f.q('[data-row-key="context:row:messages"]').textContent, /Messages12\.3k/, 'and not added into Messages');
});

test('Context table: picking an auto-compact choice saves only the ratio for the chat\u2019s model; a refusal shows its own reason', async (t) => {
  const updates = [];
  let answer = { status: 'applied' };
  const tuning = { update: async (patch) => { updates.push(patch); return answer; } };
  const f = await hub({ summary: { context: NEXT_SEND(14000, { breakdown_detail: DETAIL(14000), auto_compact_ratio: 0.87 }) },
    mount: { getModelTuning: () => tuning, getActiveModel: (id) => (id === SID ? 'qwen3.8' : '') } });
  t.after(() => { f.api.dispose(); f.window.close(); });
  const menus = [];
  f.window.inventoryContextMenu = { show: (opts) => menus.push(opts), hide: () => {} };
  const control = f.q('[data-context-auto]');
  assert.equal(control.getAttribute('aria-label'), 'Auto-compact at 87%');
  control.click();
  assert.deepEqual(menus[0].items.map((item) => item.label), ['70%', '75%', '80%', '85%', '87%', '90%'], 'an off-list saved value is a sixth choice');
  const fetches = f.bridge.summaryCalls.length;
  menus[0].onHide(); // the menu closes before its item acts, as inventoryContextMenu does
  await menus[0].items[1].action();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(updates, [{ modelId: 'qwen3.8', ratio: 0.75 }]);
  assert.ok(f.bridge.summaryCalls.length > fetches, 'a saved choice asks for a fresh preview');
  answer = { status: 'rejected', reason: 'active_stream' };
  f.q('[data-context-auto]').click();
  menus[1].onHide();
  await menus[1].items[0].action();
  await flush();
  assert.match(f.q('.session-context-refusal').textContent, /active stream/);
  const bare = await hub({ summary: { context: NEXT_SEND(14000, { breakdown_detail: DETAIL(14000), auto_compact_ratio: 0.87 }) } });
  t.after(() => { bare.api.dispose(); bare.window.close(); });
  assert.equal(bare.q('[data-context-auto]').disabled, true, 'no bridge: disabled, not hidden');
  assert.match(bare.q('[data-context-auto]').title, /not available/);
});

test('Context table: Memory lists the always-on memories with the titles the renderer reads for those ids only', async (t) => {
  const asked = [];
  const memory = [{ id: '42', tokens: 60 }, { id: '7', tokens: 40 }];
  const f = await hub({ summary: { context: NEXT_SEND(14000, { breakdown_detail: DETAIL(14000, undefined, memory) }) },
    mount: { readMemoryTitles: (ids) => { asked.push(ids); return Promise.resolve({ 42: 'Prefers tabs' }); } } });
  t.after(() => { f.api.dispose(); f.window.close(); });
  assert.match(f.q('[data-context-fold="memory"]').textContent, /Memory · 2/);
  assert.deepEqual(asked, [], 'nothing is read until Memory opens');
  f.q('[data-context-fold="memory"]').click();
  await flush();
  assert.deepEqual(asked, [['42', '7']]);
  const items = f.doc.getElementById(f.q('[data-context-fold="memory"]').getAttribute('aria-controls')).textContent;
  assert.match(items, /Prefers tabs/);
  assert.match(items, /Memory 7/);
  const none = await hub({ summary: { context: NEXT_SEND(14000, { breakdown_detail: DETAIL(14000) }) } });
  t.after(() => { none.api.dispose(); none.window.close(); });
  assert.equal(none.q('[data-row-key="context:row:memory"]'), null, 'no memory category, no Memory row');
});
