'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const view = require('../renderer/chat/renderer-subagent-monitor-view');
const progressView = require('../renderer/chat/renderer-transcript-agent-progress');
const { createTranscriptThinkingRenderer } = require('../renderer/chat/renderer-transcript-thinking');

const metadata = {
  subagent_report: {
    task_id: 'child-1',
    label: '<Inspect persistence>',
    status: 'failed',
    terminal_reason: 'deadline_exceeded',
    summary: '<script>alert(1)</script>',
    evidence: [{ relative_path: 'services/backend/store.js', summary: 'Canonical writer.' }],
    tools_used: ['read_file'],
    budget: { elapsed_ms: 1_500 },
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    error: { code: 'CMP-AGENT-0001', message: 'Timed out', retryable: true },
  },
};

test('terminal summary uses the inventory action primitive and stable inspector hook', () => {
  const html = view.renderTerminalSummary(metadata, { key: 'call-1' });
  assert.match(html, /<button[^>]*data-subagent-open="call-1"/);
  assert.match(html, /aria-controls="subagentInspector"/);
  assert.match(html, /title="Open helper monitor: &lt;Inspect persistence&gt;,/);
  assert.doesNotMatch(html, /<script>/);
  for (const status of ['completed', 'failed', 'partial', 'cancelled']) { // the words carry the state, not a dot
    const row = view.renderTerminalSummary({ subagent_report: { task_id: 'c', label: 'Survey', status, budget: {} } }, { key: 'k' });
    assert.match(row, new RegExp(`summary-meta">1 helper · ${status === 'partial' ? 'Partly done' : status}`, 'i'));
    assert.doesNotMatch(row, /status-dot|subagent-monitor-dot/, status);
  }
});

test('a helper in the chat is one plain line: label, meta, chevron, no card border', () => {
  const { JSDOM } = require('jsdom');
  const fs = require('node:fs');
  const path = require('node:path');
  const css = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chat-subagent-monitor.css'), 'utf8');
  const html = view.renderTerminalSummary({ subagent_report: { task_id: 'c', label: 'Survey', status: 'completed', budget: { elapsed_ms: 72_000 } } }, { key: 'k' });
  const dom = new JSDOM(`<style>${css}</style><div class="turn-row-list" id="in">${html}</div><div id="out">${html}</div>`);
  try {
    const { document } = dom.window;
    const line = document.querySelector('#in .subagent-summary-trigger');
    assert.deepEqual([...line.children].map((child) => child.className.split(' ').pop()),
      ['subagent-summary-label', 'subagent-summary-meta', 'subagent-summary-open-label'], 'one row of parts');
    assert.equal(line.querySelector('.subagent-summary-meta').textContent, '1 helper · Completed · 1m 12s');
    assert.equal(line.querySelector('.subagent-summary-open-label').getAttribute('aria-hidden'), 'true', 'the chevron is not read');
    assert.match(line.getAttribute('aria-label'), /^Open helper monitor: Survey, 1 helper · Completed · 1m 12s$/, 'the button keeps its name');
    const style = (selector) => dom.window.getComputedStyle(document.querySelector(selector));
    assert.equal(style('#in .subagent-summary-trigger').display, 'flex');
    assert.equal(style('#in .subagent-summary-trigger').borderTopWidth, '0px', 'no border');
    assert.equal(style('#in .subagent-summary-trigger').minHeight, 'var(--tl-row-h)', 'one row tall');
    assert.equal(style('#out .subagent-summary-trigger').display, 'grid', 'elsewhere the trigger keeps its card');
  } finally {
    dom.window.close();
  }
});

test('live delegate source routes to the subagent summary without task-type metadata', () => {
  const step = {
    source: 'delegate',
    toolCallId: 'call-live',
    childTaskId: 'child-live',
    childOrdinal: 1,
    childCount: 1,
    childLabel: 'Task 1',
    status: 'running',
    startedAt: Date.now(),
  };

  const progressHtml = progressView.renderAgentProgressRow({ steps: [step] });
  const thinkingHtml = createTranscriptThinkingRenderer({
    escapeHtml(value) { return String(value); },
  }).renderAgentStatusWidget({ agent_status_steps: [step] });

  assert.match(progressHtml, /data-subagent-open="call-live"/);
  assert.match(thinkingHtml, /data-subagent-open="call-live"/);
});

test('live summary renders only the newest active delegate call', () => {
  const steps = [{
    source: 'delegate', toolCallId: 'call-older', childTaskId: 'child-older',
    childOrdinal: 1, childCount: 1, childLabel: 'Older task', status: 'completed',
    childTerminal: true, startedAt: 1_000, updatedAt: 1_500,
  }, {
    source: 'delegate', toolCallId: 'call-newer', childTaskId: 'child-newer',
    childOrdinal: 1, childCount: 1, childLabel: 'Newer task', status: 'running',
    startedAt: 2_000, updatedAt: 2_500,
  }];

  const html = view.renderLiveSummary(steps, { now: 3_000 });

  assert.match(html, /data-subagent-open="call-newer"/);
  assert.match(html, /1 helper /);
  assert.doesNotMatch(html, /call-older/);
});
const modelUtils = require('../renderer/chat/renderer-subagent-monitor-model');

function batchModel(tasks, extra = {}) {
  return modelUtils.buildMonitorViewModel({ terminal: { kind: 'batch', report: { status: 'completed', tasks, ...extra } }, key: 'call-1' });
}

const CHILDREN = [
  { task_id: 'a', label: 'Survey <renderer>', status: 'completed', summary: 'Summary A.', budget: { elapsed_ms: 41_000, tool_results_used: 7 }, usage: { input_tokens: 1_000, output_tokens: 200, total_tokens: 1_200, model: 'qwen-test' } },
  { task_id: 'b', label: 'Survey sidecar', status: 'failed', terminal_reason: 'budget_exhausted', summary: 'Summary B.', budget: { elapsed_ms: 12_000 } },
];

test('the tree page: parent row, one treeitem button per child, footer totals', () => {
  const parts = view.renderMonitor(batchModel(CHILDREN), { page: 'tree' });
  assert.match(parts.header, /<h2[^>]*>Helpers<\/h2>/);
  assert.doesNotMatch((parts.header + parts.body + parts.footer).replace(/<[^>]+>/g, ''), /ubagent/, 'one name, Helpers');
  assert.match(parts.header, /data-subagent-close="true"/);
  assert.match(parts.body, /role="tree"/);
  assert.match(parts.body, /Jenny<\/span>/);
  assert.match(parts.body, /Delegated research/);
  const rows = parts.body.match(/<button[^>]*role="treeitem"[^>]*>/g) || [];
  assert.equal(rows.length, 2, 'each child is one actionButton treeitem');
  assert.match(rows[0], /data-subagent-select="a"/);
  assert.match(parts.body, /Survey &lt;renderer&gt;/);
  assert.match(parts.body, /Completed · <span>41s<\/span> · 7 steps/);
  assert.match(parts.body, /Failed · Reached its work limit/);
  assert.equal(parts.footer.replace(/<[^>]+>/g, ''), '2 tasks · 7 steps · 1.2k tokens · partially reported');
  assert.doesNotMatch(parts.body, /subagent-monitor-master|subagent-monitor-detail\b/, 'no two-column markup');
});

test('the tree footer leaves tokens out when no usage came back', () => {
  const parts = view.renderMonitor(batchModel([{ task_id: 'a', status: 'completed', summary: 'A' }, { task_id: 'b', status: 'completed', summary: 'B' }]), { page: 'tree' });
  assert.doesNotMatch(parts.footer, /tokens|Unavailable/i);
  assert.doesNotMatch(view.renderMonitor(batchModel([{ task_id: 'a', status: 'failed', summary: 'A', usage: { total_tokens: 0 } }]), { page: 'detail' }).footer, /tokens/i, 'a zero is left out too');
});

test('the drill-in page: back control, title and status line, report, evidence, uncertainties', () => {
  const steps = [{ tool: 'read_file', display: 'Read file', ok: true, target: 'src/a.js' }];
  const parts = view.renderMonitor(batchModel([{
    ...CHILDREN[0], steps, answer: '## Findings\n\n- one\n- two', uncertainties: ['Not sure about X'],
    evidence: [{ relative_path: 'services/backend/store.js', line_start: 8, line_end: 9, summary: 'Canonical writer.', provenance: 'tool_observed' }],
  }]), { page: 'detail' });
  assert.match(parts.header, /data-subagent-back="true"/);
  assert.match(parts.body, /Tool observed/, 'tool-observed provenance is labelled');
  assert.match(parts.header, /title="Back to helper list"/);
  assert.match(parts.body, /<h2[^>]*class="subagent-detail-title"[^>]*>Survey &lt;renderer&gt;<\/h2>/);
  assert.match(parts.body, /Completed · <span>41s<\/span> · 7 steps</, 'state, time, steps; no model');
  assert.doesNotMatch(parts.body, />Steps<|subagent-step-list/, 'Overview lists no steps');
  assert.match(parts.body, />Report</);
  assert.match(parts.body, /Findings/, 'the answer renders through markdown, not as a raw paragraph');
  assert.doesNotMatch(parts.body, /## Findings/);
  assert.match(parts.body, /data-chat-path-open="services\/backend\/store.js"/);
  assert.match(parts.body, /services\/backend\/store.js:8-9/);
  assert.match(parts.body, />Uncertainties</);
  assert.match(parts.body, /Not sure about X/);
  assert.doesNotMatch(parts.body, /Technical details/, 'the technical disclosure is for errors only');
  assert.match(parts.footer.replace(/<[^>]+>/g, ''), /^qwen-test · 1\.2k tokens/, 'model and tokens');
  assert.doesNotMatch(parts.footer, /41s/, 'the time is not repeated');
  assert.match(parts.footer, /data-inv-collapsible/, 'the usage grid sits behind a Details disclosure');
  assert.match(parts.footer, />Details</);
});

test('a script in the answer is escaped or sanitized, never injected', () => {
  const parts = view.renderMonitor(batchModel([{
    ...CHILDREN[0], answer: 'Before <script>alert(1)</script> after <img src=x onerror=alert(2)>',
  }]), { page: 'detail' });
  assert.doesNotMatch(parts.body, /<script/i);
  assert.doesNotMatch(parts.body, /<img[^>]*onerror/i);
  assert.match(parts.body, /Before/, 'the text around the payload still renders');
  assert.match(parts.body, /after/);
});

test('a report without an answer shows its summary as Summary and says the answer was not kept', () => {
  const parts = view.renderMonitor(batchModel([CHILDREN[0]]), { page: 'detail' });
  assert.match(parts.body, /Summary A\./);
  assert.match(parts.body, />Summary</);
  assert.doesNotMatch(parts.body, />Report</);
  assert.match(parts.body, /The full answer wasn&#39;t saved for this run\.|The full answer wasn't saved for this run\./);
});

test('a failed helper says why, what it had found, and the code only under Technical details', () => {
  const failure = { kind: 'bad_tool_call', code: 'CMP-AI-0005', message: 'x', detail: 'Bad <args>' };
  const monitor = batchModel([CHILDREN[1]]);
  Object.assign(monitor.selected, { failure, lastNote: 'Found **two** files <script>x</script>', access: 'read' });
  const body = view.renderMonitor(monitor, { page: 'detail' }).body;
  const order = ['>Why it stopped<', 'The model wrote a tool call that Jenny could not read. Nothing in the project was changed.',
    '>What it had found<', '<strong>two</strong>', 'Technical details · CMP-AI-0005', 'Bad &lt;args&gt;'].map((needle) => body.indexOf(needle));
  assert.ok(order.every((index, i) => index > 0 && (i === 0 || index > order[i - 1])), JSON.stringify(order));
  assert.doesNotMatch(body, /<script>x|Summary B|wasn/);
  assert.equal(body.split('CMP-AI-0005').length, 2, 'the code shows once');
  monitor.selected.access = 'write';
  assert.doesNotMatch(view.renderMonitor(monitor, { page: 'detail' }).body, /Nothing in the project/, 'a writer may have changed files');
  Object.assign(monitor.selected, { failure: null, lastNote: '', access: 'read', error: { message: 'Boom <b>' } });
  const bare = view.renderMonitor(monitor, { page: 'detail' }).body;
  assert.match(bare, /Boom &lt;b&gt; Nothing in the project was changed\./);
  assert.doesNotMatch(bare, />What it had found</);
  monitor.selected.error = null;
  assert.match(view.renderMonitor(monitor, { page: 'detail' }).body, /Reached its work limit Nothing|Reached its work limit\. Nothing/);
});

test('a stopped or never-started helper shows its last note, else its summary', () => {
  for (const status of ['cancelled', 'rejected', 'skipped_budget']) {
    const bare = view.renderMonitor(batchModel([{ task_id: 'a', status, summary: 'Never ran <b>.' }]), { page: 'detail' }).body;
    assert.match(bare, />Summary<[\s\S]*Never ran/, status);
    assert.doesNotMatch(bare, />Report<|>Why it stopped</);
    const noted = view.renderMonitor(batchModel([{ task_id: 'a', status, summary: 'S', transcript: [{ kind: 'text', text: 'Half way.' }] }]), { page: 'detail' }).body;
    assert.match(noted, />What it had found<[\s\S]*Half way\./, status);
  }
});

test('a partly done helper says what is left in its own words, once, and the report drops that line', () => {
  const answer = '**PARTIAL:** the <b>tests</b> in `a_b.js` are unread\n\nThe store writes twice.';
  const monitor = batchModel([{ ...CHILDREN[0], answer, budget: { max_steps: 4, iterations_used: 4, elapsed_ms: 1_000 } }]);
  assert.equal(monitor.selected.status, 'partial');
  const body = view.renderMonitor(monitor, { page: 'detail' }).body;
  assert.match(body, /Partly done · <span>1s<\/span>/);
  assert.match(body, /Not finished: the &lt;b&gt;tests&lt;\/b&gt; in a_b\.js are unread/);
  assert.doesNotMatch(body, /PARTIAL|step limit/, 'the line in its own words wins');
  assert.ok(body.indexOf('Not finished') < body.indexOf('>Report<'));
  assert.equal(body.split('The store writes twice.').length, 2, 'the report prints once');
});

test('the Work row counts by kind, opens the Transcript, and is plain text when there is nothing to open', () => {
  const monitor = batchModel([{ ...CHILDREN[0], helper_id: 'w-1' }]);
  monitor.selected.toolCounts = { grep_search: 12, glob_files: 1, read_file: 8, git_log: 4, run_command: 2, odd_tool: 1 };
  const row = (html) => html.match(/<(button|div)[^>]*subagent-brief-row[^>]*>[\s\S]*?<\/\1>/g)?.find((part) => part.includes('>Work<')) || '';
  const open = row(view.renderMonitor(monitor, { page: 'detail' }).body);
  assert.match(open, /^<button/);
  assert.match(open, /data-subagent-show-view="a"/);
  assert.match(open, /data-view="transcript"/);
  assert.match(open, /title="Open the transcript"/);
  assert.match(open, />13 searches, 8 files read, 4 Git checks, 3 other steps</);
  monitor.selected.pruned = true;
  const body = view.renderMonitor(monitor, { page: 'detail' }).body;
  assert.match(row(body), /^<div/);
  assert.doesNotMatch(body, /data-subagent-show-view/);
  assert.match(body, /The steps of this helper were cleared to save space\./);
  monitor.selected.toolCounts = null;
  assert.equal(row(view.renderMonitor(monitor, { page: 'detail' }).body), '', 'no steps, no row');
});

test('a failed read of the helper\'s own chat is said, with Try again', () => {
  const monitor = batchModel([{ ...CHILDREN[0], answer: 'Kept.' }]);
  assert.doesNotMatch(view.renderMonitor(monitor, { page: 'detail' }).body, /full chat\./);
  monitor.selected.readFailed = true;
  const body = view.renderMonitor(monitor, { page: 'detail' }).body;
  assert.ok(body.indexOf('Kept.') < body.indexOf('Could not read this helper'), 'under the report');
  assert.match(body, /<button[^>]*data-subagent-retry-read="a"[^>]*>Try again</);
});

test('a report with an answer titles it Answer and adds no not-saved note', () => {
  const parts = view.renderMonitor(batchModel([{ ...CHILDREN[0], answer: 'Full answer.' }]), { page: 'detail' });
  assert.match(parts.body, />Report</);
  assert.doesNotMatch(parts.body, /wasn/);
  assert.doesNotMatch(parts.body, /Summary A\./);
});

test('a running child with nothing to show yet says its stage and that the report comes later', () => {
  const live = modelUtils.buildMonitorViewModel({ now: 5_000, steps: [{
    source: 'delegate', toolCallId: 'call-1', childTaskId: 'child-1', childOrdinal: 1, childCount: 1,
    childLabel: 'Live survey', status: 'running', summary: 'Reading the repo', startedAt: 1_000, updatedAt: 4_000,
  }], key: 'call-1' });
  const parts = view.renderMonitor(live, { page: 'detail' });
  assert.match(parts.body, /Reading the repo/);
  assert.match(parts.body, />Now<[\s\S]*The report appears here when it finishes\./);
  assert.match(parts.body, /data-subagent-live-elapsed="child:child-1"/);
  assert.doesNotMatch(parts.body, />Report</, 'no report section while running');
});

test('Now: the live text, else the last note, then the running step; queued shows only its summary', () => {
  const step = { source: 'delegate', toolCallId: 'call-1', childTaskId: 'a', childOrdinal: 1, childCount: 1, childLabel: 'Survey', status: 'running', summary: 'Reading', startedAt: 1_000, updatedAt: 2_000 };
  const transcript = [{ kind: 'text', text: 'Old note.' }, { kind: 'text', text: 'Reading the <b>store</b>.' },
    { kind: 'tool', call_id: 'c1', tool: 'read_file', display: 'Read File', status: 'running', input: '{"path":"src/<s>.js"}' }];
  const page = (extra) => view.renderMonitor(modelUtils.buildMonitorViewModel({ steps: [{ ...step, ...extra }], key: 'call-1', now: 3_000 }), { page: 'detail' }).body;
  const noted = page({ childActivity: { sequence: 1, steps: [], step_count: 1, text: '', transcript_version: 1, transcript } });
  assert.match(noted, />Now<[\s\S]*Reading the[\s\S]*>Reading<\/span>[\s\S]*&lt;s&gt;\.js[\s\S]*The report appears here/);
  assert.doesNotMatch(noted, /Old note|<b>store|<s>\.js/);
  const live = page({ childActivity: { sequence: 2, steps: [], step_count: 1, text: 'Old note.\n\nReading the <b>store</b>.\n\nThe answer is', text_truncated: true, transcript_version: 1, transcript } });
  assert.match(live, /The answer is[\s\S]*Live text limit reached/);
  assert.doesNotMatch(live, /Reading the/);
  const again = page({ childActivity: { sequence: 2, steps: [], step_count: 1, text: 'Old note.\n\nReading the <b>store</b>.\n\n', transcript_version: 1, transcript } });
  assert.match(again, />Now<[\s\S]*Reading the/);
  assert.doesNotMatch(again, /Old note/, 'only the newest note, though the live text still holds the earlier ones');
  const queued = page({ status: 'queued' });
  assert.match(queued, /subagent-live-summary">Reading</);
  assert.doesNotMatch(queued, />Now<|report appears here/);
  assert.match(page({ status: 'queued', childActivity: { sequence: 3, steps: [], step_count: 1, text: '', transcript_version: 1, transcript } }), />Now<[\s\S]*Reading the[\s\S]*report appears here/, 'queued between two steps');
});

test('an error child shows the technical details disclosure; the ids take the pane suffix', () => {
  const parts = view.renderMonitor(batchModel([{
    ...CHILDREN[1], error: { code: 'CMP-AGENT-0001', message: 'Timed out', retryable: true },
  }]), { page: 'detail', idSuffix: '-pane1' });
  assert.match(parts.body, /Technical details · CMP-AGENT-0001/);
  assert.match(parts.body, /id="subagentInspectorTitle-pane1"/);
  assert.ok([...parts.body.matchAll(/ id="([^"]+)"/g)].every((match) => match[1].endsWith('-pane1')), 'every id is suffixed');
});

test('a child with unreported usage never shows the batch subtotal as its own', () => {
  const model = modelUtils.buildMonitorViewModel({
    terminal: { kind: 'batch', report: {
      status: 'completed',
      tasks: [CHILDREN[0], { ...CHILDREN[1], status: 'completed' }],
      usage: { input_tokens: 1_000, output_tokens: 200, total_tokens: 1_200, partial: true },
    } },
    key: 'call-1',
    selectedKey: 'b',
  });
  assert.equal(model.selected.label, 'Survey sidecar');
  assert.equal(model.selected.usage, null);
  const parts = view.renderMonitor(model, { page: 'detail' });
  assert.doesNotMatch(parts.footer, /tokens|partially reported/i);
  assert.doesNotMatch(parts.footer, /subagent-usage-grid/);
  const tree = view.renderMonitor(model, { page: 'tree' });
  assert.match(tree.footer, /1\.2k tokens · partially reported/, 'the aggregate stays in the tree footer');
});

test('the drill-in reads Task, Work, Report in that order; the task is one row that opens, escaped plain text', () => {
  const prompt = 'Read the quarterly <script>x</script> statement.\nFind Schedule D Part 3.\nQuote the last common-stock row.\nCite the page.';
  const parts = view.renderMonitor(batchModel([{
    ...CHILDREN[0], prompt, answer: 'Found it.', steps: [{ tool: 'read_file', display: 'Read File', ok: true, target: 'a.pdf' }],
  }]), { page: 'detail' });
  const task = parts.body.indexOf('>Task<');
  const work = parts.body.indexOf('>Work<');
  const report = parts.body.indexOf('>Report<');
  assert.ok(task > 0 && task < work && work < report, 'Task, then Work, then Report');
  assert.match(parts.body, /class="inv-collapsible-trigger subagent-brief-row"[^>]*aria-expanded="false"/);
  assert.match(parts.body, /class="inv-collapsible-content subagent-brief-full"[^>]*hidden/);
  assert.doesNotMatch(parts.body, /<script>x/);
  assert.match(parts.body, /&lt;script&gt;x&lt;\/script&gt;/);
});

test('a task the title already says, or an old report without one, adds no Task row', () => {
  const same = view.renderMonitor(batchModel([{ ...CHILDREN[0], prompt: 'Survey <renderer>' }]), { page: 'detail' });
  assert.doesNotMatch(same.body, />Task</);
  const old = view.renderMonitor(batchModel([CHILDREN[0]]), { page: 'detail' });
  assert.doesNotMatch(old.body, />Task</);
  const short = view.renderMonitor(batchModel([{ ...CHILDREN[0], prompt: 'Survey the renderer for dead code.' }]), { page: 'detail' });
  assert.match(short.body, />Task</);
});

test('the answer has a Copy button; the cut note shows only when the answer was cut', () => {
  const whole = view.renderMonitor(batchModel([{ ...CHILDREN[0], answer: 'Full answer.' }]), { page: 'detail' });
  assert.match(whole.body, /data-subagent-copy="a"/);
  assert.match(whole.body, /data-subagent-copy-status/);
  assert.doesNotMatch(whole.body, /Cut at/);
  const cut = view.renderMonitor(batchModel([{ ...CHILDREN[0], answer: 'Long answer.', answer_truncated: true }]), { page: 'detail' });
  assert.match(cut.body, /Cut at 4,000 characters\./);
});

test('a child that spent every turn says so under its status, unless its reason already does', () => {
  const hit = view.renderMonitor(batchModel([{ ...CHILDREN[0], budget: { max_steps: 10, iterations_used: 10, elapsed_ms: 1_000 } }]), { page: 'detail' });
  assert.match(hit.body, /Reached its step limit \(10 of 10\)\. The answer may be incomplete\./);
  const under = view.renderMonitor(batchModel([{ ...CHILDREN[0], budget: { max_steps: 10, iterations_used: 8, elapsed_ms: 1_000 } }]), { page: 'detail' });
  assert.doesNotMatch(under.body, /step limit/);
  const reason = view.renderMonitor(batchModel([{ ...CHILDREN[1], budget: { max_steps: 10, iterations_used: 10 } }]), { page: 'detail' });
  assert.doesNotMatch(reason.body, /step limit \(/, 'budget_exhausted already reads "Reached its work limit"');
});

test('a child with a transcript gets the Overview | Transcript switch; Overview stays the default', () => {
  const parts = view.renderMonitor(batchModel([{ ...CHILDREN[0], transcript: [{ kind: 'text', text: 'A note.' }] }]), { page: 'detail' });
  assert.match(parts.body, /class="inv-segmented subagent-view-switch"[^>]*data-subagent-view="a"/);
  assert.match(parts.body, /aria-checked="true"[^>]*data-value="overview"|data-value="overview"[^>]*aria-checked="true"/);
  assert.doesNotMatch(view.renderMonitor(batchModel([CHILDREN[0]]), { page: 'detail' }).body, /subagent-view-switch/, 'no transcript, no switch');
  const helper = batchModel([{ ...CHILDREN[0], helper_id: 'w-1' }]);
  assert.match(view.renderMonitor(helper, { page: 'detail' }).body, /subagent-view-switch/, 'a helper with its own chat has the tabs');
  helper.children[0].pruned = true;
  assert.doesNotMatch(view.renderMonitor(helper, { page: 'detail' }).body, /subagent-view-switch/, 'unless that chat was cleared');
});

test('a running child shows the switch before its first transcript entry', () => {
  const model = modelUtils.buildMonitorViewModel({ steps: [{
    source: 'delegate', toolCallId: 'call-new', childTaskId: 'child-new', childOrdinal: 1, childCount: 1, status: 'running',
    childActivity: { sequence: 1, steps: [], step_count: 0, text: '' },
  }], key: 'call-new' });
  assert.match(view.renderMonitor(model, { page: 'detail' }).body, /subagent-view-switch/);
});

test('a delegation whose details were too large says where the answer is, on both pages', () => {
  const model = require('../renderer/chat/renderer-subagent-monitor-model');
  const step = { source: 'delegate', toolCallId: 'call-1', childTaskId: 'a', childOrdinal: 1, childCount: 1, childLabel: 'Survey', status: 'running', startedAt: 1, updatedAt: 2 };
  const tooLarge = { tool_result: { call_id: 'call-1', metadata: { _externalized: true } } };
  const settled = model.buildMonitorFromMessages([{ agent_status_steps: [step] }, tooLarge], 'call-1');
  const note = /Helper details were too large to show here\. The answer is in the delegate tool result in the chat\./;
  assert.match(view.renderMonitor(settled, { page: 'tree' }).body, note);
  assert.match(view.renderMonitor(settled, { page: 'detail' }).body, note);
  const live = model.buildMonitorFromMessages([{ agent_status_steps: [step] }], 'call-1');
  assert.doesNotMatch(view.renderMonitor(live, { page: 'tree' }).body, /too large/);
});

test('a write child shows where its change is kept, or that nothing changed', () => {
  const page = (worktree) => view.renderMonitor(batchModel([{ ...CHILDREN[0], answer: 'Done.', worktree }]), { page: 'detail' }).body;
  const kept = page({ branch: 'jenny-helper/fix-<1>', path: 'C:/wt/fix', kept: true, files_changed: 2, insertions: 5, deletions: 1, commits: 0 });
  assert.match(kept, />Worktree</);
  assert.match(kept, /Kept on branch jenny-helper\/fix-&lt;1&gt;\. Files changed: 2\. Lines: \+5 −1\. Commits: 0\./);
  assert.match(kept, /C:\/wt\/fix/);
  assert.match(page({ branch: 'b', path: 'p', kept: true, files_changed: null }), /its changes could not be counted/);
  const removed = page({ branch: 'b', path: 'C:/wt/gone', kept: false, files_changed: 0, insertions: 0, deletions: 0, commits: 0 });
  assert.match(removed, /No changes; its worktree was removed\./);
  assert.doesNotMatch(removed, /C:\/wt\/gone/);
  assert.doesNotMatch(page(undefined), />Worktree</);
});

test('Runs (row 195): the panel header is one back control carrying the helper it came from, with no title or Close', () => {
  for (const page of ['tree', 'detail']) {
    const parts = view.renderMonitor(batchModel(CHILDREN), { page });
    assert.match(parts.runsHeader, /data-subagent-runs-back="helper:call-1:b"/);
    assert.equal(parts.runsHeader.replace(/<[^>]+>/g, ''), 'Runs');
    assert.match(parts.runsHeader, /aria-label="Back to Runs"/);
    assert.doesNotMatch(parts.runsHeader, /data-subagent-close|data-subagent-back|subagent-monitor-title/);
    assert.match(parts.header, /data-subagent-close="true"/, 'the dock keeps its own header');
  }
});

test('Runs (row 195): helperRuns lists every child of every delegation, running and settled, and ignores plain messages', () => {
  const step = (extra) => ({ source: 'delegate', toolCallId: 'call-1', childTaskId: 'a', childLabel: 'Scan', status: 'running', startedAt: 1_000, updatedAt: 2_000, ...extra });
  const done = { tool_result: { call_id: 'call-2', metadata: { subagent_batch_report: { status: 'completed', tasks: CHILDREN } } } };
  const rows = view.helperRuns([{ role: 'user', content: 'hi' }, { agent_status_steps: [step(), step({ childTaskId: 'b', childLabel: 'Check', status: 'completed', childTerminal: true })] }, done]);
  assert.deepEqual(rows.map((row) => [row.id, row.label, row.live, row.failed]), [
    ['helper:call-1:a', 'Scan', true, false], ['helper:call-1:b', 'Check', false, false],
    ['helper:call-2:a', 'Survey <renderer>', false, false], ['helper:call-2:b', 'Survey sidecar', false, true]]);
  assert.deepEqual([rows[0].delegationKey, rows[0].childKey, rows[0].statusLabel, rows[0].startedAtMs, rows[0].endedAtMs], ['call-1', 'a', 'Running', 1_000, 0]);
  assert.deepEqual(view.helperRuns([{ role: 'user', content: 'hi' }]), []);
  assert.deepEqual(view.helperRuns(null), []);
});

// Row 206 C32: a helper's page.
const strip = (html) => html.replace(/<[^>]+>/g, '');
function livePage(stepExtra = {}, input = { tasks: [{ task: 'Survey the repo and list its tests in detail please', mode: 'read' }] }, child = {}) {
  const messages = [
    { kind: 'tool_use', tool_call: { call_id: 'call-1', tool_name: 'delegate', input } },
    { agent_status_steps: [{ source: 'delegate', toolCallId: 'call-1', childTaskId: 'a', childOrdinal: 1, childCount: 1, childLabel: 'Survey', status: 'running', startedAt: 1_000, updatedAt: 2_000, ...stepExtra }] },
  ];
  const monitor = modelUtils.buildMonitorFromMessages(messages, 'call-1', '', 5_000);
  Object.assign(monitor.selected, child); // what the controls add to a live child
  return view.renderMonitor(monitor, { page: 'detail' });
}

test('C32: the header holds a Stop that is disabled with its reason', () => {
  const { header: body, body: page } = livePage();
  const reason = 'Stopping one helper is not available yet. Stop the turn to stop them all.';
  const stop = body.match(/<button[^>]*data-subagent-stop[^>]*>[^<]*<\/button>/)[0];
  assert.match(stop, /aria-disabled="true"/);
  assert.match(stop, new RegExp(`title="${reason}"`));
  assert.match(stop, new RegExp(`aria-description="${reason}"`));
  assert.doesNotMatch(stop, / disabled/, 'stays focusable so the reason can be reached');
  assert.doesNotMatch(page, /data-subagent-stop|data-subagent-open-chat/, 'the actions left the head');
});

test('the header holds one right-hand group in every header: Background and Stop, then Open as full chat', () => {
  const running = livePage({ helperId: 'w-1', controlRef: 'ref-1', canStop: true }, undefined, { canPromote: true });
  for (const name of ['header', 'helpersHeader', 'runsHeader', 'backHeader']) {
    const html = running[name];
    const order = ['subagent-monitor-header-actions', 'data-subagent-promote=', 'data-subagent-stop=', 'data-subagent-open-chat='].map((needle) => html.indexOf(needle));
    assert.ok(order.every((index, i) => index > 0 && (i === 0 || index > order[i - 1])), `${name} ${order}`);
    assert.equal(html.split('subagent-monitor-header-actions').length, 2, 'one group');
    assert.match(html, /subagent-header-action subagent-header-action--waiting/);
  }
  assert.match(running.header, /data-subagent-close/, 'the dock keeps Close');
  const settled = view.renderMonitor(batchModel([{ ...CHILDREN[0], helper_id: 'w-1' }]), { page: 'detail' });
  assert.match(settled.backHeader, /<button[^>]*class="btn btn--ghost btn--sm subagent-header-action"[^>]*data-subagent-open-chat="a"/);
  assert.doesNotMatch(settled.backHeader, /data-subagent-stop|--waiting/);
  const tree = view.renderMonitor(batchModel([{ ...CHILDREN[0], helper_id: 'w-1' }]), { page: 'tree' });
  assert.doesNotMatch(tree.backHeader + tree.header, /data-subagent-open-chat/);
});

test('C32: the status line is state, time and steps; model and effort sit in the footer; the access line names the mode', () => {
  const status = (extra) => strip(livePage(extra).body.match(/subagent-detail-status">(.*?)<\/div>/)[1]);
  assert.match(status({ model: 'qwen-test', reasoningEffort: 'medium' }), /^Running · \d+s$/);
  const footer = strip(livePage({ model: 'qwen-test', reasoningEffort: 'medium' }).footer);
  assert.match(footer, /^qwen-testDetailsqwen-test · medium effort/);
  assert.match(livePage({ reasoningEffort: '<b>x</b>' }).footer, /&lt;b&gt;x&lt;\/b&gt; effort/, 'the effort word is escaped');
  assert.match(livePage().body, /subagent-detail-access">Read-only helper</);
  assert.match(livePage({}, { tasks: [{ task: 'Change the files as asked here', mode: 'write' }] }).body, /subagent-detail-access">Helper with write access</);
  assert.doesNotMatch(view.renderMonitor(batchModel([CHILDREN[0]]), { page: 'detail' }).body, /subagent-detail-access/, 'nothing known, no line');
});

test('C32: a running helper shows the prompt its delegate call carries; the message box is disabled with its reason', () => {
  const parts = livePage({}, { tasks: ['Survey the repo and list its tests in detail please <b>'] });
  assert.match(parts.body, />Task<\/span>[\s\S]*Survey the repo and list its tests in detail please &lt;b&gt;/);
  const box = parts.footer.match(/<div class="subagent-monitor-message">[\s\S]*<\/div>/)[0];
  assert.match(box, /<textarea[^>]* disabled/);
  assert.match(strip(box), /A helper cannot take messages while it works\. It reports back to Jenny when it finishes\./);
  assert.equal(view.renderMonitor(batchModel(CHILDREN), { page: 'tree' }).footer.includes('subagent-monitor-message'), false, 'the tree page has no box');
});

test('C32: the panel gets the Runs header for a Runs open and Back otherwise; the dock keeps its own', () => {
  const parts = view.renderMonitor(batchModel(CHILDREN), { page: 'tree' });
  assert.equal(strip(parts.backHeader), 'Back');
  assert.match(parts.backHeader, /data-subagent-panel-back="true"/);
  assert.doesNotMatch(parts.backHeader, /data-subagent-runs-back|data-subagent-close/);
  assert.match(parts.runsHeader, /data-subagent-runs-back/);
});

test('C32: a finished helper has nothing to stop and takes no message: no Stop, no message box', () => {
  const parts = view.renderMonitor(batchModel([CHILDREN[0]]), { page: 'detail' });
  assert.match(parts.body, /subagent-detail-title/);
  assert.doesNotMatch(parts.body, /data-subagent-stop/);
  assert.doesNotMatch(parts.footer, /subagent-monitor-message/);
  assert.match(livePage().header, /data-subagent-stop/, 'a running one keeps both');
  assert.match(livePage().footer, /subagent-monitor-message/);
});

// Row 257 2C: Overview | Transcript | Diff.
test('the tabs always offer Diff: enabled with the worktree for a writing helper, disabled with its reason for a reading one', () => {
  const transcript = [{ kind: 'text', text: 'A note.' }];
  const read = view.renderMonitor(batchModel([{ ...CHILDREN[0], transcript }]), { page: 'detail', views: new Map([['a', 'diff']]) });
  assert.match(read.body, /data-value="diff"[^>]*title="This helper can only read, so it has no changes\."[^>]*disabled|disabled[^>]*data-value="diff"/);
  assert.doesNotMatch(read.body, />Worktree</);
  assert.match(read.body, />Summary</, 'a Diff the helper cannot have falls back to the Overview');
  const worktree = { branch: 'wt/a', kept: true, files_changed: 1, insertions: 2, deletions: 0, commits: 1, path: 'C:/w/a' };
  const write = view.renderMonitor(batchModel([{ ...CHILDREN[0], transcript, worktree }]), { page: 'detail', views: new Map([['a', 'diff']]) });
  assert.match(write.body, /aria-checked="true"[^>]*data-value="diff"|data-value="diff"[^>]*aria-checked="true"/);
  assert.match(write.body, />Worktree</);
  assert.doesNotMatch(write.body, />Summary</, 'the Overview sections give way');
  const overview = view.renderMonitor(batchModel([{ ...CHILDREN[0], transcript, worktree }]), { page: 'detail' });
  assert.doesNotMatch(overview.body, />Worktree</, 'with the tabs the worktree is the Diff tab\'s');
  const noRecord = batchModel([{ ...CHILDREN[0], transcript }]);
  noRecord.children[0].access = 'write'; // the delegate call's mode (the model sets it from the chat's messages)
  const writeNoRecord = view.renderMonitor(noRecord, { page: 'detail', views: new Map([['a', 'diff']]) });
  assert.match(writeNoRecord.body, /No changes recorded for this helper yet\./);
});

// Row 257 2F: "Open as full chat" in a helper's detail.
function both(monitor) { const parts = view.renderMonitor(monitor, { page: 'detail' }); return parts.backHeader + parts.body; }
test('Open as full chat: enabled for a settled helper, disabled and focusable with its reason while it runs, absent for a non-helper', () => {
  const sessionDetail = require('../renderer/chat/renderer-subagent-session-detail');
  const page = (state) => both(sessionDetail.monitorFromChild(sessionDetail.childFromSession({ helperSessionId: 'hs-1', workId: 'w-1',
    title: '<b>Survey</b>', state, startedAt: 1_000, endedAt: 2_000 }, null, 5_000)));
  const button = (body) => body.match(/<button[^>]*data-subagent-open-chat[^>]*>[^<]*<\/button>/)?.[0] || '';
  for (const state of ['completed', 'failed', 'cancelled']) {
    const settled = button(page(state));
    assert.match(settled, />Open as full chat</, state);
    assert.match(settled, /data-subagent-open-chat="session:hs-1"/);
    assert.doesNotMatch(settled, /aria-disabled|title=|\sdisabled/, `${state}: enabled, with no reason`);
  }
  for (const state of ['queued', 'running', 'stopping', 'needs_attention']) { // needs_attention: the backend refuses it too
    const waiting = button(page(state));
    assert.match(waiting, /aria-disabled="true"/, state);
    assert.match(waiting, /title="Available when this helper finishes\."/);
    assert.match(waiting, /aria-description="Available when this helper finishes\."/);
    assert.doesNotMatch(waiting, /\sdisabled[\s>]/, `${state}: never hidden, still focusable`);
  }
  const live = livePage().backHeader + livePage().body; // a foreground delegation child without a helper id: an old sidecar helper, not a unified one
  assert.doesNotMatch(live, /data-subagent-open-chat/);
  assert.doesNotMatch(both(batchModel([CHILDREN[0]])), /data-subagent-open-chat/, 'nor a delegation report');
  const helperChild = batchModel([{ ...CHILDREN[0], helper_id: 'w-1' }]);
  assert.match(button(both(helperChild)), /data-subagent-open-chat="a"/, 'a settled unified child by its work id');
  assert.doesNotMatch(page('completed'), /<b>Survey<\/b>/, 'model text stays escaped');
});

test('Follow up (3D): the header says Attempt n past the first and a Pruned chip with its reason; the composer is the finished helper\'s footer', () => {
  const sessionDetail = require('../renderer/chat/renderer-subagent-session-detail');
  const monitor = (state, extra) => sessionDetail.monitorFromChild(sessionDetail.childFromSession({ helperSessionId: 'hs-2', workId: 'w-2', title: '<i>Reader</i>', state, startedAt: 1_000, endedAt: 2_000, ...extra }, null, 5_000));
  const head = (extra, state = 'completed') => view.renderMonitor(monitor(state, extra), { page: 'detail' });
  const first = head({ attempt: 1, pruned: false }).body;
  assert.doesNotMatch(first, /Attempt|Pruned/, 'a first attempt that kept its transcript has no chips');
  const second = head({ helperId: 'w-1', attempt: 2, attemptMode: 'exact' }).body;
  assert.match(second, /subagent-detail-chip[^>]*>[^<]*<span[^>]*>Attempt 2</);
  assert.doesNotMatch(second, /Pruned/);
  const pruned = head({ pruned: true }).body;
  assert.match(pruned, /title="Its conversation was cleared to save space; its report is kept\."[^>]*>[^]*?>Pruned</);
  assert.doesNotMatch(pruned, /<i>Reader<\/i>/, 'the title stays text');
  const calls = [];
  const followUp = { composer: (child, suffix) => { calls.push([child.helperSessionId, suffix]); return '<div data-test-composer></div>'; } };
  const done = view.renderMonitor(monitor('completed'), { page: 'detail', idSuffix: '-b', followUp });
  assert.match(done.footer, /data-test-composer/);
  assert.deepEqual(calls, [['hs-2', '-b']]);
  const running = view.renderMonitor(monitor('running'), { page: 'detail', followUp });
  assert.doesNotMatch(running.footer, /data-test-composer/, 'a running helper keeps its message box');
  assert.match(running.footer, /data-subagent-message/);
  assert.doesNotMatch(view.renderMonitor(monitor('completed'), { page: 'detail' }).footer, /data-test-composer/, 'no composer until the module has loaded');
});

test('Follow up (3D): a repaint keeps the typed follow-up, its place and the focused button', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<body><div id="host"></div></body>');
  const doc = dom.window.document;
  const host = doc.getElementById('host');
  const markup = (owner) => `<div class="subagent-monitor-body" data-subagent-page="detail"></div><div><textarea data-subagent-follow-up-text="${owner}"></textarea>`
    + '<button data-subagent-follow-up="auto" type="button">Follow up</button></div>';
  view.updateMarkup(host, markup('hs-1'));
  const field = host.querySelector('textarea');
  field.value = 'Half typed';
  host.querySelector('button').focus();
  view.preserveLiveState(host, () => view.updateMarkup(host, markup('hs-1')));
  assert.equal(host.querySelector('textarea'), field, 'the field node stays');
  assert.equal(field.value, 'Half typed');
  assert.equal(doc.activeElement, host.querySelector('button'));
  field.focus();
  view.preserveLiveState(host, () => view.updateMarkup(host, markup('hs-1')));
  assert.equal(doc.activeElement, field);
  const tabs = (lead) => `${lead}<div data-subagent-view="hs-1"><button aria-checked="true">Transcript</button></div>`;
  host.innerHTML = tabs('');
  host.querySelector('button').focus();
  view.preserveLiveState(host, () => view.updateMarkup(host, tabs('<p>Loading</p>')));
  assert.equal(doc.activeElement?.textContent, 'Transcript', 'the tab keeps focus when its row is rebuilt');
});
