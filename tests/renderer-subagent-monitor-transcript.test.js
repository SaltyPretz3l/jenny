// new-test-file: a new surface (the lazy transcript module), and the view test is at its 600-line cap.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');
const view = require('../renderer/chat/renderer-subagent-monitor-view');
const modelUtils = require('../renderer/chat/renderer-subagent-monitor-model');
const transcriptView = require('../renderer/chat/renderer-subagent-monitor-transcript');

const tool = (name, input, extra = {}) => ({
  kind: 'tool', call_id: `${name}-${JSON.stringify(input)}`, tool: name, display: 'Shown Name', status: 'completed', input: JSON.stringify(input), output: 'out', ...extra,
});

function monitor(transcript, report = {}) {
  return modelUtils.buildMonitorViewModel({ terminal: { kind: 'single', report: {
    task_id: 'a', label: 'Find it', status: 'completed', summary: 'S', prompt: 'Find the <b>figure</b>.', answer: 'Zebra.', transcript, ...report,
  } }, key: 'call-1' });
}

function page(model, idSuffix = '') {
  return view.renderMonitor(model, { page: 'detail', idSuffix, views: new Map([['a', 'transcript']]) }).body;
}

function rows(html) {
  const dom = new JSDOM(`<div>${html}</div>`);
  return [...dom.window.document.querySelectorAll('.subagent-transcript > li')];
}

const text = (node, selector) => node.querySelector(selector)?.textContent || '';
const line = (entry) => {
  const [row] = rows(page(monitor([entry])));
  return [text(row, '.tool-call-name'), text(row, '.tool-call-summary'), text(row, '.tool-call-meta')];
};

test('every tool row: action, target and what came back, finished and running', () => {
  const lines = { kind: 'lines', start: 141, end: 160 };
  const changes = { kind: 'changes', added: 4, removed: 1 };
  const cases = [
    ['read_file', { path: 'src/deep/a.js' }, lines, 'Read', 'Reading', 'a.js', 'lines 141–160'],
    ['grep_search', { pattern: 'x\\d', path: 'src/a.js' }, { kind: 'matches', count: 734 }, 'Searched', 'Searching', '“x\\d” in a.js', '734 matches'],
    ['grep_search', { pattern: 'y' }, { kind: 'matches', count: 1 }, 'Searched', 'Searching', '“y”', '1 match'],
    ['grep_search', { pattern: 'z' }, { kind: 'matches', count: 0 }, 'Searched', 'Searching', '“z”', 'no matches'],
    ['glob_files', { pattern: 'docs/*.md' }, { kind: 'files', count: 12 }, 'Listed', 'Listing', 'docs/*.md', '12 files'],
    ['list_dir', { path: 'docs' }, undefined, 'Listed', 'Listing', 'docs', ''],
    ['git_log', { path: 'a/b.js' }, undefined, 'Git log', 'Git log', 'b.js', ''],
    ['git_show', { ref: 'HEAD~1' }, undefined, 'Git show', 'Git show', 'HEAD~1', ''],
    ['git_status', {}, undefined, 'Git status', 'Git status', '', ''],
    ['git_diff', { path: 'a.js' }, undefined, 'Git diff', 'Git diff', 'a.js', ''],
    ['write_file', { path: 'o/n.js' }, changes, 'Wrote', 'Writing', 'n.js', '+4 −1'],
    ['edit_file', { path: 'o/e.js' }, changes, 'Edited', 'Editing', 'e.js', '+4 −1'],
    ['web_search', { query: 'q' }, undefined, 'Shown Name', 'Shown Name', 'Search web for q', ''],
  ];
  for (const [name, input, hint, done, live, target, right] of cases) {
    assert.deepEqual(line(tool(name, input, { hint })), [done, target, right], `${name} ${JSON.stringify(input)}`);
    assert.deepEqual(line(tool(name, input, { status: 'running' })), [live, target, ''], `${name} running`);
  }
  const [row] = rows(page(monitor([tool('read_file', { path: 'src/deep/a.js' })])));
  assert.equal(row.querySelector('.tool-call-summary').getAttribute('title'), 'src/deep/a.js', 'the full path is the tooltip');
  assert.equal(row.querySelector('.tool-call-duration'), null, 'no time on the row');
});

test('only a running or failed step has a dot; a failed one says why; the time is in the opened row', () => {
  const [done, live, failed, stopped] = rows(page(monitor([
    tool('read_file', { path: 'a' }, { ms: 820 }),
    tool('read_file', { path: 'b' }, { status: 'running' }),
    tool('read_file', { path: 'c' }, { status: 'failed', output: 'No <such> file\nmore', error_code: 'CMP-TOOL-0001' }),
    tool('read_file', { path: 'd' }, { status: 'interrupted' }),
  ])));
  assert.equal(done.querySelector('.status-dot'), null);
  assert.equal(stopped.querySelector('.status-dot'), null);
  assert.ok(live.querySelector('.status-dot'));
  assert.ok(failed.querySelector('.status-dot--error'));
  assert.equal(text(failed, '.tool-call-meta'), 'No <such> file');
  assert.match(done.querySelector('.subagent-transcript-call-detail').textContent, /Took 820ms/);
});

test('model text is escaped in the task, a note, a target, a hint and a reason', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const failed = monitor([{ kind: 'text', text: evil }, tool('read_file', { path: evil }, { hint: { kind: 'lines', start: evil, end: 2 } }),
    tool('grep_search', { pattern: evil }, { status: 'failed', output: evil })], { status: 'failed', prompt: evil });
  failed.selected.error = { message: evil };
  const html = page(failed);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /Stopped here: &lt;img/);
});

test('notes head their steps, a thought is one line, an empty one is not drawn, a live one shimmers', () => {
  const html = page(monitor([
    { kind: 'thought', text: 'Find it.', ms: 3_100 }, { kind: 'thought', text: '' }, { kind: 'text', text: 'Found **it**.', truncated: true },
    tool('read_file', { path: 'a' }, { output: 'page <script>x</script>', output_chars: 9_412, input_truncated: true }),
  ]));
  const list = rows(html);
  assert.equal(list.length, 3);
  assert.equal(text(list[0], '.reasoning-row-name'), 'Thought for 3.1s');
  assert.equal(list[0].querySelector('.status-dot'), null);
  assert.ok(list[1].querySelector('.subagent-transcript-note strong'));
  assert.match(list[1].textContent, /Cut to keep the chat light\./);
  assert.match(list[2].textContent, /Output cut: \d+ of 9,412 characters kept\. Input cut\./);
  assert.doesNotMatch(html, /<script>x|subagent-transcript-run|tool-run-failed/, 'no groups');
  const live = page(monitor([{ kind: 'thought', text: '', live: true }], { status: 'running' }));
  assert.match(live, /shimmer-active[^>]*>Thinking…/);
});

test('the Task row, then the list, then the closing line; the report is not printed again', () => {
  const body = page(monitor([{ kind: 'text', text: 'A note.' }], { evidence: [{ relative_path: 'a.js', summary: 'Row.' }] }));
  const order = ['>Task<', 'A note.', 'Read the report in Overview'].map((needle) => body.indexOf(needle));
  assert.ok(order.every((index, i) => index > 0 && (i === 0 || index > order[i - 1])), JSON.stringify(order));
  assert.match(body, /<button[^>]*data-subagent-show-view="a"[^>]*data-view="overview"/);
  assert.doesNotMatch(body, /Zebra|>Evidence<|>Report</);
  const own = monitor([{ kind: 'text', text: 'A note.' }, tool('read_file', { path: 'a' }), { kind: 'thought', text: 'Hm.' }, { kind: 'text', text: 'The whole report.' }]);
  own.selected.answer = 'The whole report.';
  assert.doesNotMatch(page(own), /The whole report/, 'its own chat ends with the report');
  assert.match(page(own), /A note\.[\s\S]*Hm\./);
  const failed = monitor([{ kind: 'text', text: 'A note.' }], { status: 'failed', answer: '' });
  failed.selected.failure = { kind: 'no_model', code: '', message: '', detail: '' };
  const stopped = page(failed);
  assert.match(stopped, /Stopped here: No model was loaded\./);
  assert.doesNotMatch(stopped, /Read the report/);
  const cancelled = page(monitor([{ kind: 'text', text: 'A note.' }], { status: 'cancelled' }));
  assert.doesNotMatch(cancelled, /Stopped here|Read the report/);
});

test('entries that did not fit are counted: earlier ones first, later ones last', () => {
  const early = monitor([{ kind: 'text', text: 'A note.' }]);
  Object.assign(early.selected, { transcriptDropped: 12, transcriptDroppedFrom: 'start' });
  const body = page(early);
  assert.ok(body.indexOf('12 earlier steps are not shown. Open as full chat to see everything.') < body.indexOf('A note.'));
  const late = page(monitor([{ kind: 'text', text: 'A note.' }], { transcript_dropped: 4 }));
  assert.ok(late.indexOf('4 later steps were not kept.') > late.indexOf('A note.'));
});

test('row ids stay the same when older entries drop and when new ones arrive', () => {
  const entries = [{ kind: 'thought', text: 'One.' }, tool('read_file', { path: 'a' }), { kind: 'thought', text: 'Two.' },
    { ...tool('read_file', { path: 'b' }), call_id: '' }];
  const ids = (list, dropped) => {
    const model = monitor(list);
    Object.assign(model.selected, { transcriptDropped: dropped, transcriptDroppedFrom: 'start' });
    return rows(page(model, '-p')).map((row) => row.querySelector('[data-inv-collapsible]').getAttribute('data-inv-collapsible'));
  };
  const all = ids(entries, 0);
  assert.equal(new Set(all).size, all.length, 'unique');
  assert.deepEqual(ids(entries.slice(2), 2), all.slice(2));
  assert.deepEqual(ids([...entries, { kind: 'thought', text: 'Three.' }], 0).slice(0, 4), all);
  const twice = ids([tool('read_file', { path: 'a' }), tool('read_file', { path: 'a' })], 0);
  assert.equal(new Set(twice).size, 2, 'a repeated call id still gets its own row');
});

test('a running step whose path is still withheld names no file', () => {
  assert.deepEqual(line(tool('read_file', { path: '<path>' }, { status: 'running' })).slice(0, 2), ['Reading', '']);
  assert.deepEqual(line(tool('grep_search', { pattern: 'x', path: '<path>' }, { status: 'running' })).slice(0, 2), ['Searching', '“x”']);
});

test('a repaint that drops the oldest step and adds a new one keeps the rows between as they are', () => {
  const { window } = new JSDOM('<!doctype html><div id="host"></div>');
  const host = window.document.getElementById('host');
  const step = (n) => ({ ...tool('read_file', { path: `${n}.js` }), call_id: `c${n}` });
  const paint = (numbers, dropped) => {
    const model = monitor(numbers.map(step), { status: 'running' });
    Object.assign(model.selected, { transcriptDropped: dropped, transcriptDroppedFrom: 'start' });
    view.updateMarkup(host, page(model));
  };
  paint([1, 2, 3], 0);
  const kept = [...host.querySelectorAll('[data-row]')].slice(1);
  paint([2, 3, 4], 1);
  assert.deepEqual([...host.querySelectorAll('[data-row]')].map((row) => row.getAttribute('data-row')), ['c-c2', 'c-c3', 'c-c4']);
  assert.deepEqual([...host.querySelectorAll('[data-row]')].slice(0, 2).map((row, i) => row === kept[i]), [true, true]);
  assert.match(host.textContent, /1 earlier step is not shown/);
});

test('receipts keep their place after the steps; a running transcript offers Jump to latest', () => {
  const model = monitor([{ kind: 'text', text: 'A note.' }], { status: 'running', messages: [{ sender: 'parent', status: 'queued', excerpt: 'Also <b>' }] });
  const html = transcriptView.renderTranscript(model.selected, '', {
    taskRow: () => '', failureReason: () => '', readFailed: () => '', stateDot: () => '', disclosure: () => '', renderMarkdown: (value) => value,
  });
  assert.ok(html.indexOf('subagent-message-receipt') > html.indexOf('A note.'));
  assert.match(html, /Also &lt;b&gt;/);
  assert.match(html, /data-subagent-jump-latest/);
  assert.doesNotMatch(html, /Read the report|Stopped here/);
});

test('Jump to latest stays pinned in the scrolling transcript, and hidden hides it', () => {
  const css = loadCascade();
  assertDeclares(css, '.subagent-jump-wrap', { position: 'sticky', 'inset-block-end': '0' });
  assertDeclares(css, '.subagent-jump-wrap[hidden]', { display: 'none' });
});

test('a saved report with only its step log still lists the steps', () => {
  const [row] = rows(page(monitor([], { helper_id: 'w-1', steps: [{ tool: 'read_file', display: 'Read File', ok: true, target: 'src/a.js', range: 'lines 1–20' }] })));
  assert.deepEqual([text(row, '.tool-call-name'), text(row, '.tool-call-summary'), text(row, '.tool-call-meta')], ['Read', 'src/a.js', 'lines 1–20']);
});

test('a failed read of the helper\'s own chat is said here too', () => {
  const model = monitor([{ kind: 'text', text: 'A note.' }]);
  model.selected.readFailed = true;
  assert.match(page(model), /Could not read this helper[\s\S]*data-subagent-retry-read="a"/);
});

test('transcript call bodies stay out of the chat\'s shared Show more / copy registry', () => {
  const detailBody = require('../renderer/chat/renderer-tool-detail-body');
  const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
  const html = page(monitor([tool('grep_search', { pattern: 'x' }, { output: long })]));
  const copyId = /<code id="(subagent-call-[^"]+)"/.exec(html)?.[1];
  assert.ok(copyId, 'the call body renders');
  assert.match(html, /data-detail-clamped="true"/, 'a long output still clamps behind Show more');
  assert.equal(detailBody.getFullText(copyId), null, 'nothing was registered');
});
