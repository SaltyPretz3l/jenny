'use strict';
// new-test-file: renderer/chat/renderer-session-rail-sections.js is a new module (the Session column's lazy builders).

/* Row 206 wave 3: the builders of the Session column's Environment, Outputs, Changes and Background tasks sections,
   the Changes menu items, their markup through the render module, and the startup model drawing none of them while
   the lazy module is absent. No DOM beyond parsing the markup. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const sections = require('../renderer/chat/renderer-session-rail-sections.js');
const model = require('../renderer/chat/renderer-session-rail-model.js');
const render = require('../renderer/chat/renderer-session-rail-render.js');

const jt = (key, fallback, params) => (params ? String(fallback).replace(/\{(\w+)\}/g, (m, n) => params[n]) : String(fallback));
const wrap = (data, state = 'available') => ({ state, sampled_at: null, reason: null, data });
const ENV = { project_name: 'jenny', display_path: 'D:\\Work\\jenny', branch: 'main', worktree_id: null, execution_environment: 'local', run_mode: 'ask' };
const parse = (html) => new JSDOM(`<body>${html}</body>`).window.document;
const HOSTILE = '<img src=x onerror=1>';

test('Environment: rows in order, the host word beside the project, and the folded value from the parts that exist', () => {
  const env = sections.buildEnvironment(ENV, jt, { hub: { seams: { settings: true, move: true, runMode: true }, memory: true } });
  assert.deepEqual(env.rows.map((row) => row.key), ['project', 'path', 'branch', 'context', 'runmode']);
  assert.deepEqual([env.rows[0].host, env.rows[0].gearOff, env.rows[3].text, env.rows[3].meta], ['Local', '', 'Instructions and memory', ''], 'no counts yet: no value');
  assert.deepEqual([env.valueText, env.foldedValue, env.defaultOpen], ['', 'jenny · main · Ask', true]);
  const none = sections.buildEnvironment({ execution_environment: 'sandbox' }, jt, {});
  assert.deepEqual([none.rows[0].host, none.rows[0].gearOff, none.foldedValue], ['Sandbox', 'Settings is not available here.', '']);
});

test('Environment markup: the project button keeps the move menu, the host word is muted text, the gear opens Settings › Projects', () => {
  const env = sections.buildEnvironment({ ...ENV, project_name: HOSTILE }, jt, { hub: { seams: { move: true } } });
  const doc = parse(render.bodyHtml(env));
  assert.equal(doc.querySelector('img'), null);
  const project = doc.querySelector('[data-rail-project="move"]');
  assert.deepEqual([project.textContent, project.getAttribute('aria-haspopup'), project.title], [HOSTILE, 'menu', 'Move this chat to another project']);
  assert.equal(doc.querySelector('.session-hub-host').textContent, ' · Local');
  const gear = doc.querySelector('[data-rail-open-settings="runtime"]');
  assert.deepEqual([gear.getAttribute('aria-label'), gear.title, gear.disabled], ['Project settings', 'Settings is not available here.', true]);
  const folder = doc.querySelector('[data-rail-copy-path]');
  assert.deepEqual([folder.getAttribute('data-rail-copy-path'), folder.querySelector('.session-rail-folder-name').textContent], ['D:\\Work\\jenny', 'jenny']);
  assert.equal(doc.querySelector('[data-rail-runmode]').querySelectorAll('[role="radio"]').length, 3);
});

test('Outputs: one row per item sent, the kind word title-cased, the count from total_count; nothing to show is no section', () => {
  const items = [
    { artifact_id: 'a1', display_name: 'flag-count.json', kind: 'document', availability: 'available' },
    { artifact_id: 'a2', display_name: '', kind: 'script', availability: 'available' },
    { artifact_id: 'a3', display_name: 'gone.png', kind: 'image', availability: 'error' },
    { artifact_id: '', display_name: 'no id', kind: 'document' },
  ];
  const built = sections.buildOutputs(wrap({ items, total_count: 9 }), jt);
  assert.deepEqual([built.key, built.title, built.valueText, built.defaultOpen], ['outputs', 'Outputs', '9', true]);
  assert.deepEqual(built.rows.map((row) => [row.text, row.meta, row.icon, row.resourceRef, row.disabled]),
    [['flag-count.json', 'Document', 'doc', 'a1', false], ['a2', 'Script', 'code', 'a2', false], ['gone.png', 'Image', 'image', 'a3', true]]);
  assert.equal(built.rows[2].title, 'This output is no longer available.');
  assert.equal(sections.buildOutputs(wrap({ items }, 'stale'), jt).valueText, '3 · stale');
  for (const wrapper of [null, wrap({ items: [] }), wrap({ items }, 'checking'), wrap(null), wrap({ items }, 'unavailable')]) assert.equal(sections.buildOutputs(wrapper, jt), null);
  const doc = parse(render.bodyHtml(sections.buildOutputs(wrap({ items: [{ artifact_id: 'a"1', display_name: HOSTILE, kind: 'document' }] }), jt)));
  assert.equal(doc.querySelector('img'), null);
  assert.equal(doc.querySelector('[data-rail-surface="outputs"]').getAttribute('data-rail-resource'), 'a"1');
});

test('Changes: one flat row with the counts and a Review split button; no counts is no section', () => {
  const built = sections.buildChanges(wrap({ scope: 'working_tree', file_count: 2, additions: 17, deletions: 6 }), jt);
  assert.deepEqual([built.key, built.flat, built.rows.length], ['changes', true, 1]);
  const html = render.sectionHtml({ ...built, open: true }, 'p');
  const doc = parse(html);
  assert.equal(doc.querySelector('[data-rail-section]'), null, 'no head and no chevron');
  assert.deepEqual([...doc.querySelectorAll('.session-rail-count')].map((node) => node.textContent), ['+17', '\u22126']);
  assert.equal(doc.querySelector('[data-row-key="changes:review"]').getAttribute('data-rail-surface'), 'changes');
  const caret = doc.querySelector('[data-rail-changes-menu]');
  assert.deepEqual([caret.getAttribute('aria-label'), caret.getAttribute('aria-haspopup')], ['More review actions', 'menu']);
  assert.equal(sections.buildChanges(wrap({ file_count: 0, additions: 0, deletions: 0 }), jt), null);
  assert.equal(sections.buildChanges(wrap({ file_count: 3 }, 'checking'), jt), null);
  assert.match(parse(render.bodyHtml(sections.buildChanges(wrap({ file_count: 1, additions: 2, deletions: 0 }, 'stale'), jt))).body.textContent, /\+2 \u22120stale/);
});

test('Changes menu items: the diff on the working tree, Open in Git, and Undo on This chat; no detail API, no items', () => {
  const calls = [];
  const detail = { open: (request) => calls.push(request), openInGit: () => calls.push('git') };
  const items = sections.changesMenuItems({ detail, ownerSessionId: 's1', pane: 'P', opener: 'C', jt });
  assert.deepEqual(items.map((item) => item.label), ['Review', 'Open in Git', 'Undo…']);
  items.forEach((item) => item.action());
  assert.deepEqual(calls, [{ surface: 'changes', ownerSessionId: 's1', opener: 'C', pane: 'P' }, 'git', { surface: 'changes', scope: 'this_chat', ownerSessionId: 's1', opener: 'C', pane: 'P' }]);
  assert.equal(sections.changesMenuItems({ detail: { open() {} }, jt })[1].disabled, true, 'no openInGit: greyed out');
  assert.deepEqual(sections.changesMenuItems({ detail: null, jt }), []);
});

test('Background tasks: a clock only from a start time above 0, Stop for a linked chat only with the seam, escaped labels', () => {
  const runs = sections.normalizeRuns([
    { id: 'chat:k1', kind: 'linked', label: HOSTILE, startedAt: '2026-12-01T10:00:00.000Z', sessionId: 'k1' },
    { id: 'helper:h', kind: 'helper', label: 'Helper', startedAt: 0 },
    { id: 'job:x', kind: 'mystery', label: 'unknown kind' },
  ]);
  assert.deepEqual(runs.map((run) => [run.kind, run.startedAt > 0]), [['linked', true], ['helper', false], ['helper', false]], 'an unknown kind reads as a helper');
  const built = sections.buildBackgroundTasks(runs, null, jt, 0, { seams: { stopRun: true } }, true);
  assert.deepEqual([built.title, built.valueText, built.runningCount], ['Background tasks', '3', 3]);
  const doc = parse(render.bodyHtml(built));
  assert.equal(doc.querySelector('img'), null);
  assert.equal(doc.querySelectorAll('[data-rail-started-at]').length, 1, 'only the linked chat has a start time');
  assert.equal(doc.querySelector('[data-rail-run-stop]').getAttribute('aria-label'), `Stop ${HOSTILE}`);
  assert.equal(parse(render.bodyHtml(sections.buildBackgroundTasks(runs, null, jt, 0, {}, true))).querySelector('[data-rail-run-stop]'), null);
  const standIn = sections.buildBackgroundTasks(runs, null, jt, 0, { seams: { stopRun: true } }, false);
  assert.equal(parse(render.bodyHtml(standIn)).querySelector('[data-rail-run-stop]'), null, 'rows from the summary: the Runs list cannot reach them, so no Stop');
  assert.equal(sections.buildBackgroundTasks([], null, jt, null, {}), null);
});

test('the startup model draws no Environment, Outputs, Changes or Background tasks while the lazy module is absent', () => {
  const key = require.resolve('../renderer/chat/renderer-session-rail-sections.js');
  const real = require.cache[key];
  require.cache[key] = { ...real, exports: null };
  try {
    const summary = { session_id: 's1', environment: wrap(ENV), context: wrap({ used_tokens: 10, capacity_tokens: 100, scope: 'request' }),
      outputs: wrap({ items: [{ artifact_id: 'a1', display_name: 'x' }], total_count: 1 }), changes: wrap({ file_count: 1, additions: 1, deletions: 0 }) };
    const vm = model.buildRailViewModel({ summary, sessionId: 's1', jt, getRunningRows: () => [{ id: 'job:a', kind: 'command', label: 'npm test' }], getFinishedCount: () => 2 });
    assert.deepEqual(vm.sections.map((section) => section.key), ['context']);
    assert.equal(model.attentionOf(vm), null);
  } finally {
    require.cache[key] = real;
  }
});
