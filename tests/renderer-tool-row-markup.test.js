const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTurnRowToolRenderUtils,
  getToolStatusLabel,
  getToolStatusSeverity,
} = require('../renderer/chat/renderer-turn-row-tool-render-utils');
const {
  createProjectionContextPipeline,
} = require('../renderer/chat/renderer-render-pipeline-projection-context');

const utils = createTurnRowToolRenderUtils({});

test('retry target resolves only to the exact latest response in the owning turn', () => {
  const pipeline = createProjectionContextPipeline();
  const messages = [
    { id: 'assistant-old', role: 'assistant', content: 'old response' },
    { id: 'assistant-latest', role: 'assistant', content: 'latest response' },
  ];
  const turnIdByMessageId = new Map([
    ['assistant-old', 'turn-old'],
    ['assistant-latest', 'turn-latest'],
  ]);
  assert.equal(pipeline.resolveRetryMessageIdForToolRow(
    { turn_id: 'turn-latest' }, messages, { turnIdByMessageId }
  ), 'assistant-latest');
  assert.equal(pipeline.resolveRetryMessageIdForToolRow(
    { turn_id: 'turn-old' }, messages, { turnIdByMessageId }
  ), '', 'historical failure cannot target a newer response');
  const ineligibleLatest = [
    { id: 'assistant-old', role: 'assistant', status: 'complete', content: 'old response' },
    { id: 'question-latest', role: 'assistant', status: 'complete', kind: 'question_batch' },
    { id: 'streaming-latest', role: 'assistant', status: 'streaming', content: 'partial' },
  ];
  const ineligibleTurns = new Map([
    ['assistant-old', 'turn-old'], ['question-latest', 'turn-latest'], ['streaming-latest', 'turn-latest'],
  ]);
  assert.equal(pipeline.resolveRetryMessageIdForToolRow(
    { turn_id: 'turn-latest' }, ineligibleLatest, { turnIdByMessageId: ineligibleTurns }
  ), '', 'non-reply and streaming messages are never retry targets');
});

function buildCallRow(state, payloadOverrides = {}) {
  return {
    kind: 'tool_call',
    payload: {
      tool_call_id: 'call-1',
      tool_name: 'read_file',
      state,
      input_json: '{"path":"a.txt"}',
      ...payloadOverrides,
    },
  };
}

function buildResultRow(payloadOverrides = {}) {
  return {
    kind: 'tool_result',
    payload: {
      tool_call_id: 'call-1',
      tool_name: 'read_file',
      state: 'completed',
      output_text: '',
      ...payloadOverrides,
    },
  };
}

test('tool status labels delegate to the canonical tool-call-utils set', () => {
  // One label vocabulary across both tool-row families (quiet-timeline
  // overhaul): 'Error'/'Success'/'No result', never 'Errored'/'Completed'.
  assert.equal(getToolStatusLabel('interrupted'), 'Interrupted');
  assert.equal(getToolStatusLabel('abandoned'), 'No result');
  assert.equal(getToolStatusLabel('errored'), 'Error');
  assert.equal(getToolStatusLabel('completed'), 'Success');
  assert.equal(getToolStatusLabel('blocked'), 'Blocked');
  assert.equal(getToolStatusLabel('timed_out'), 'Timed out');
});

test('tool status severity splits danger, caution, and calm states', () => {
  for (const status of ['errored', 'error']) {
    assert.equal(getToolStatusSeverity(status), 'danger');
  }
  for (const status of ['timed_out', 'interrupted', 'abandoned']) {
    assert.equal(getToolStatusSeverity(status), 'caution');
  }
  for (const status of ['denied', 'cancelled', 'blocked']) {
    assert.equal(getToolStatusSeverity(status), 'calm');
  }
  for (const status of ['completed', 'running', 'awaiting_approval', 'requested', '']) {
    assert.equal(getToolStatusSeverity(status), '');
  }
});

test('cancelled tool call row carries calm severity (user stop, not a crash)', () => {
  const markup = utils.buildToolCallRowMarkup(buildCallRow('cancelled'), [], {});

  assert.match(markup, /data-tool-status="cancelled"/);
  assert.match(markup, /data-tool-severity="calm"/);
  assert.match(markup, />Cancelled</);
});

test('running tool call row carries no severity attribute', () => {
  const markup = utils.buildToolCallRowMarkup(buildCallRow('running'), [], {});

  assert.match(markup, /data-tool-status="running"/);
  assert.doesNotMatch(markup, /data-tool-severity/);
});

test('errored paired result flips the row to danger with a coded notice + retry', () => {
  const markup = utils.buildToolCallRowMarkup(buildCallRow('running'), [], {
    pairedToolResultRow: buildResultRow({
      state: 'errored',
      is_error: true,
      error_code: 'CMP-ARGS-0001',
      result_summary: 'Invalid arguments',
    }),
    retryMessageId: 'assistant-latest',
    // A failed row renders collapsed, so its detail body is not materialized
    // until the reader opens it. These assertions are about the body's
    // content, so materialize it the way expanding the row does.
    forceMaterializeToolDetails: true,
  });

  assert.match(markup, /data-tool-status="errored"/);
  assert.match(markup, /data-tool-severity="danger"/);
  assert.match(markup, /data-tool-detail-section="true" data-tool-result-outcome="failure"/);
  assert.match(markup, /Invalid arguments/);
  assert.match(markup, /CMP-ARGS-0001/);
  assert.match(markup, /data-inv-error-action="retry"/);
  assert.match(markup, /Regenerate response/);
  assert.match(markup, /data-message-id="assistant-latest"/);
  assert.doesNotMatch(markup, /Error CMP-ARGS-0001:/);
  assert.doesNotMatch(markup, /role="alert"/);
});

test('a collapsed errored row states its failure in the header without materializing the body', () => {
  const markup = utils.buildToolCallRowMarkup(buildCallRow('running'), [], {
    pairedToolResultRow: buildResultRow({
      state: 'errored', is_error: true, error_code: 'CMP-ARGS-0001', result_summary: 'Invalid arguments',
    }),
    retryMessageId: 'assistant-latest',
  });

  assert.match(markup, /data-tool-details-materialized="false"/);
  assert.match(markup, /class="tool-call-failure-summary">Invalid arguments<\/span>/);
  assert.doesNotMatch(markup, /data-tool-detail-section/);
  assert.doesNotMatch(markup, /CMP-ARGS-0001/, 'the error code chip belongs to the body');
});

test('historical failed tool rows do not offer regeneration for another response', () => {
  const markup = utils.buildToolCallRowMarkup(buildCallRow('running'), [], {
    pairedToolResultRow: buildResultRow({
      state: 'errored', is_error: true, error_code: 'CMP-ARGS-0001', result_summary: 'Invalid arguments',
    }),
    // Materialized deliberately: without it a collapsed row renders no body at
    // all and both assertions below would hold for the wrong reason.
    forceMaterializeToolDetails: true,
  });
  assert.doesNotMatch(markup, /data-inv-error-action="retry"/);
  assert.doesNotMatch(markup, /Regenerate response/);
});

test('error notice without a code drops the prefix and renders no chip', () => {
  const markup = utils.buildToolCallRowMarkup(buildCallRow('running'), [], {
    pairedToolResultRow: buildResultRow({
      state: 'errored',
      is_error: true,
      result_summary: 'Tool blew up',
    }),
    forceMaterializeToolDetails: true,
  });

  assert.match(markup, /tool-call-section--error/);
  assert.match(markup, /Tool blew up/);
  assert.doesNotMatch(markup, /unknown/i);
  assert.doesNotMatch(markup, /tool-result-notice-code/);
});

test('error notice without code or summary falls back to Tool failed', () => {
  const markup = utils.buildToolCallRowMarkup(buildCallRow('running'), [], {
    pairedToolResultRow: buildResultRow({ state: 'errored', is_error: true }),
    forceMaterializeToolDetails: true,
  });

  assert.match(markup, /tool-call-section--error/);
  assert.match(markup, />Tool failed<\/code>/);
});

test('orphan failure result row carries danger severity and ERR icon', () => {
  const markup = utils.buildToolResultRowMarkup(
    buildResultRow({ is_error: true, error_code: 'CMP-TOOL-0008', result_summary: 'Failed' }),
    [],
    {}
  );

  assert.match(markup, /data-is-error="true"/);
  assert.match(markup, /data-tool-severity="danger"/);
  assert.match(markup, />ERR</);
});

test('orphan denied result row reads calm (user stop), not a danger crash', () => {
  const markup = utils.buildToolResultRowMarkup(
    buildResultRow({ is_error: true, error_code: 'CMP-TOOL-0001', result_summary: 'Denied by policy' }),
    [],
    {}
  );

  assert.match(markup, /data-tool-severity="calm"/);
  assert.match(markup, /data-tool-result-outcome="stopped"/);
  assert.match(markup, />OFF</);
  assert.doesNotMatch(markup, /role="alert"/);
  assert.doesNotMatch(markup, /data-inv-error-action="retry-tool"/);
});

test('orphan success result row carries no severity attribute', () => {
  const markup = utils.buildToolResultRowMarkup(buildResultRow({ output_text: 'ok' }), [], {});

  assert.match(markup, /data-is-error="false"/);
  assert.doesNotMatch(markup, /data-tool-severity/);
  assert.match(markup, />OK</);
});


/* Verification gate Wave 3: the verdict for a `verify` result renders on the
 * timeline row header from the result metadata alone (spec §3). */
test('verify result rows carry the gate verdict in the header meta slot', () => {
  const markup = utils.buildToolCallRowMarkup(
    buildCallRow('completed', { tool_name: 'verify', input_json: '{"action":"gate"}' }),
    [],
    {
      pairedToolResultRow: buildResultRow({
        tool_name: 'verify',
        state: 'completed',
        result_summary: 'Verification failed: unit (failed)',
        metadata: {
          result_kind: 'verify', status: 'failed', action: 'gate', config_id: 'unit',
          passed_count: 138, failed_count: 4, duration_ms: 21400, attempt: 2, gate_on_failure: 'retry',
        },
      }),
    }
  );
  assert.match(markup, /class="tool-call-meta">Gate · Failed · 4 of 142 · 21\.4s · attempt 2</);
});

test('non-verify result rows keep an empty meta slot', () => {
  const markup = utils.buildToolCallRowMarkup(buildCallRow('completed'), [], {
    pairedToolResultRow: buildResultRow({ metadata: { result_kind: 'verify', status: 'failed' } }),
  });
  assert.doesNotMatch(markup, /tool-call-meta/);
});

test('a settled propose_change row offers Review suggestion; a refused one does not', () => {
  // Row 35: settled suggestion rows render through this trace row, not the tool
  // shell, so without the affordance a suggestion was unreachable from Chat.
  const suggested = { suggested_change: { schema_version: 1, kind: 'replace', path: 'a.py' } };
  const call = { ...buildCallRow('completed', { tool_name: 'propose_change', input_json: '{"path":"a.py"}' }), turn_id: 'turn-1' };
  const ok = utils.buildToolCallRowMarkup(call, [], {
    pairedToolResultRow: buildResultRow({ tool_name: 'propose_change', metadata: suggested }),
  });
  assert.match(ok, /data-jenny-code-review/);
  assert.match(ok, /data-scope="suggested"/);
  assert.match(ok, /data-tool-call-id="call-1"/);
  const refused = utils.buildToolCallRowMarkup(call, [], {
    pairedToolResultRow: buildResultRow({ tool_name: 'propose_change', is_error: true, metadata: suggested }),
  });
  assert.doesNotMatch(refused, /data-jenny-code-review/);
  const plain = utils.buildToolCallRowMarkup({ ...buildCallRow('completed'), turn_id: 'turn-1' }, [], {
    pairedToolResultRow: buildResultRow(),
  });
  assert.doesNotMatch(plain, /data-jenny-code-review/);
});

test('a settled scripted or move row keeps Review changes in the trace row', () => {
  // Gate 2026-10-14: run_temp_script and move_file settle into this trace row,
  // which only offered the affordance for propose_change.
  const diff = (index, file) => ({
    diff_id: `scripted:call-1:${index}`, operation_index: index, path: file, status: 'modified', review_state: 'full',
    body_kind: 'inline_hunks', additions: 1, deletions: 1, truncated: false, truncation_reason: null,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
  });
  const scripted = utils.buildToolCallRowMarkup(
    { ...buildCallRow('completed', { tool_name: 'run_temp_script', input_json: '{"code":"x"}' }), turn_id: 'turn-1' }, [], {
      pairedToolResultRow: buildResultRow({ tool_name: 'run_temp_script', metadata: {
        diffs: [diff(0, 'a.txt'), diff(1, 'b.txt')],
        scripted_change_review: { schema_version: 1, state: 'observed', certainty: 'observed_during_call', call_outcome: 'succeeded',
          changed_paths: ['a.txt', 'b.txt'], changed_path_count: 2, diff_count: 2, summary_only_count: 0, omitted_count: 0,
          coverage: 'git_status_paths' },
      } }),
    });
  assert.match(scripted, /data-jenny-code-review/);
  assert.match(scripted, /data-scope="turn"/);
  const moved = utils.buildToolCallRowMarkup(
    { ...buildCallRow('completed', { tool_name: 'move_file', input_json: '{"source":"a.txt","destination":"b.txt"}' }), turn_id: 'turn-1' }, [], {
      pairedToolResultRow: buildResultRow({ tool_name: 'move_file', metadata: { diffs: [diff(0, 'b.txt')] } }),
    });
  assert.match(moved, /data-jenny-code-review/);
  const noTurn = utils.buildToolCallRowMarkup(buildCallRow('completed', { tool_name: 'move_file' }), [], {
    pairedToolResultRow: buildResultRow({ tool_name: 'move_file', metadata: { diffs: [diff(0, 'b.txt')] } }),
  });
  assert.doesNotMatch(noTurn, /data-jenny-code-review/);
});

/* Row 221 C7 (owner pick D3 A): in the minimal tool row the file name stands beside the verb,
 * in every transcript view. The headless harness loads no stylesheet, so the markup is proven
 * from the real builder and the layout from the sheets' rules; the rendered row is an owner gate. */
test('the minimal tool row puts the path after the verb in every view (row 221 C7)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { JSDOM } = require('jsdom');

  const markup = utils.buildToolCallRowMarkup(
    buildCallRow('completed', { tool_name: 'write_file', input_json: '{"path":"Cargo.toml"}' }),
    [],
    { pairedToolResultRow: buildResultRow({ tool_name: 'write_file', metadata: { diff: { additions: 3, deletions: 0 } } }) }
  );
  const header = new JSDOM(`<body>${markup}</body>`).window.document.querySelector('.tool-call-row--minimal > .tool-call-row-header');
  assert.ok(header, 'a minimal tool row with a header');
  const [toggle, chip] = header.children;
  assert.ok(toggle.classList.contains('tool-call-row-toggle'), 'the toggle comes first');
  assert.ok(chip.classList.contains('tool-path-chip'), 'the file link is the toggle\'s next sibling, never inside it');
  assert.equal(chip.textContent, 'Cargo.toml');
  assert.equal(toggle.querySelector('.tool-path-chip'), null, 'a link never sits inside the button');
  const parts = [...toggle.querySelectorAll('.tool-call-name, .tool-call-status-cluster')];
  assert.deepEqual(parts.map((part) => part.className), ['tool-call-name', 'tool-call-status-cluster'],
    'the toggle holds the verb before the status cluster');
  assert.equal(toggle.querySelector('.tool-call-status-cluster .tool-call-disclosure') !== null, true, 'the caret closes the cluster');

  // Layout: the sheets read as rules. `rules(css)` returns every { selector, body } pair.
  const sheet = (file) => fs.readFileSync(path.join(__dirname, '..', 'styles', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = (css) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((match) => ({ selector: match[1].trim().replace(/\s+/g, ' '), body: match[2].replace(/\s+/g, ' ').trim() }));
  const THINKING = '.chat-timeline[data-transcript-view="thinking"] .turn-row-list';
  const ownGrid = /display: grid;[\s\S]*grid-template-columns:\s*\[dot\][\s\S]*\[file\][\s\S]*\[more\][\s\S]*\[words\]/;

  // Outside the thinking view (no view prefix): the header is a grid with the path column between the verb and the words.
  const base = rules(sheet('chat-tool-block-v2.css')).filter((rule) => !rule.selector.includes('data-transcript-view'));
  const baseRule = (tail) => {
    const hits = base.filter((rule) => rule.selector.startsWith('.tool-call-row--minimal .tool-call-row-header:has(') && !rule.selector.includes(':hover') && rule.selector.endsWith(tail));
    assert.equal(hits.length, 1, `one view-free rule for ${tail}`);
    return hits[0].body;
  };
  const headerBody = base.find((rule) => /^\.tool-call-row--minimal \.tool-call-row-header:has\(.+\)$/.test(rule.selector))?.body || '';
  assert.match(headerBody, ownGrid, 'the header is a named grid in every view');
  const columns = headerBody.match(/grid-template-columns:([^;]+);/)[1];
  assert.ok(columns.indexOf('[name]') < columns.indexOf('[file]') && columns.indexOf('[file]') < columns.indexOf('[words]'), 'file column sits between the verb and the words');
  assert.ok(columns.indexOf('[words]') < columns.indexOf('1fr') && columns.indexOf('1fr') < columns.indexOf('[meta]'), 'the slack comes before the status cluster, which ends the row');
  assert.match(baseRule('> .tool-call-row-toggle'), /grid-column: 1 \/ -1;[\s\S]*grid-template-columns: subgrid;/, 'the toggle keeps its own box and spans every column');
  // Any direct child past the toggle and the path menu button (the file link, or a bare span a surface leaves in its place).
  assert.match(baseRule('> :not(.tool-call-row-toggle, .chat-path-more)'), /grid-row: 1;[\s\S]*grid-column: file;[\s\S]*z-index: 1;[\s\S]*max-width: 100%;/);
  assert.match(baseRule('.chat-path-more'), /grid-row: 1;[\s\S]*grid-column: more;/);
  assert.match(baseRule('.tool-call-name'), /grid-column: name;/);
  assert.match(baseRule('.tool-call-row-summary'), /grid-column: words;[\s\S]*max-width: none;/);
  assert.match(baseRule('.tool-call-status-cluster'), /grid-column: meta;/);
  assert.match(baseRule('.tool-call-main'), /display: contents;/);
  assert.doesNotMatch(baseRule('> .tool-call-row-toggle'), /display: contents/, 'the hover wash and the focus ring need the toggle\'s box');

  // The thinking view keeps its own placements, its hover time and its settled-icon rule.
  const thinking = rules(sheet('chat-thinking-steps.css')).filter((rule) => rule.selector.startsWith(THINKING));
  const thinkingBody = (tail) => thinking.find((rule) => rule.selector.endsWith(tail))?.body || '';
  assert.match(thinkingBody('.tool-call-row-header'), ownGrid);
  assert.match(thinkingBody('.tool-call-row-header'), /\[meta\] auto minmax\(0, 1fr\)/, 'the status cluster still follows the words there');
  assert.match(thinkingBody('.tool-path-chip'), /grid-column: file;[\s\S]*max-width: 100%;/);
  assert.match(thinkingBody('.chat-path-more'), /grid-column: more;/);
  assert.match(thinkingBody('.tool-call-name'), /grid-column: name;[\s\S]*max-width: 16em;/);
  assert.match(thinkingBody('.tool-call-row-summary'), /grid-column: words;/);
  assert.match(thinkingBody('.tool-call-status-cluster'), /grid-column: meta;/);
  assert.match(thinkingBody('.tool-result-duration'), /opacity: 0;/);
  assert.match(thinkingBody('.tool-call-file-settled .tool-call-file-icon'), /display: none;/);
  assert.match(thinkingBody('.tool-call-file-icon'), /grid-column: icon;/);
});
