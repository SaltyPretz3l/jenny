const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTurnRowToolRenderUtils,
  getToolStatusSeverity,
} = require('../renderer/chat/renderer-turn-row-tool-render-utils');
const toolCallUtils = require('../renderer/chat/tool-call-utils');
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
  assert.equal(toolCallUtils.getStatusLabel('interrupted'), 'Interrupted');
  assert.equal(toolCallUtils.getStatusLabel('abandoned'), 'No result');
  assert.equal(toolCallUtils.getStatusLabel('errored'), 'Error');
  assert.equal(toolCallUtils.getStatusLabel('completed'), 'Success');
  assert.equal(toolCallUtils.getStatusLabel('blocked'), 'Blocked');
  assert.equal(toolCallUtils.getStatusLabel('timed_out'), 'Timed out');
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
  const { JSDOM } = require('jsdom');
  const { loadCascade } = require('./helpers/css-cascade');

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
  assert.equal(toggle.querySelectorAll('.tool-call-disclosure.inv-disclosure-chevron--trailing').length, 1, 'one shared trailing chevron');

  // Layout: the rules are found by selector in the cascade, wherever their sheet is.
  const css = loadCascade();
  const THINKING = '.chat-timeline[data-transcript-view="thinking"] .turn-row-list';
  const ownGrid = (rule) => {
    const decls = new Map(rule.declarations);
    assert.equal(decls.get('display'), 'grid');
    assert.match(decls.get('grid-template-columns'), /\[dot\][\s\S]*\[file\][\s\S]*\[more\][\s\S]*\[words\]/);
  };
  // The one rule for a selector, as a Map of its declarations.
  const oneRule = (selector, message) => {
    const hits = css.rulesFor(selector);
    assert.equal(hits.length, 1, message || `one rule for ${selector}`);
    return new Map(hits[0].declarations);
  };

  // Outside the thinking view (no view prefix): the header is a grid with the path column between the verb and the words.
  // The header names the children that may follow the toggle: a :has() argument that matches any element (a bare
  // :not()) restyled the whole document on every DOM insertion (gate 2026-12-12, about 0.5 s a chunk beside a large Preview).
  const PAST = '.tool-path-chip, > .tool-path-text, > .tool-call-approval-note';
  const HEADER = `.tool-call-row--minimal .tool-call-row-header:has(> ${PAST})`;
  // The children's rules sit in a style query on the header's flag, with nothing written after the :has()
  // (row 239 F4, the test below); the class is doubled to keep the weight the :has() gave them.
  const CHILD = '.tool-call-row--minimal .tool-call-row-header.tool-call-row-header';
  const baseRule = (tail) => {
    const hits = css.rulesFor(`${CHILD}${tail}`);
    assert.equal(hits.length, 1, `one view-free rule for ${tail}`);
    assert.ok(hits[0].at.some((cond) => cond.includes('style(--tool-row-header-grid: 1)')), `${tail} asks for the header's flag`);
    return new Map(hits[0].declarations);
  };
  const headerRule = css.rulesFor(HEADER);
  assert.ok(headerRule.length > 0, 'the view-free header rule exists');
  ownGrid(headerRule[0]);
  assert.equal(new Map(headerRule[0].declarations).get('--tool-row-header-grid'), '1', 'the header raises the flag its children ask for');
  const columns = new Map(headerRule[0].declarations).get('grid-template-columns');
  assert.ok(columns.indexOf('[name]') < columns.indexOf('[file]') && columns.indexOf('[file]') < columns.indexOf('[words]'), 'file column sits between the verb and the words');
  assert.ok(columns.indexOf('[words]') < columns.indexOf('1fr') && columns.indexOf('1fr') < columns.indexOf('[meta]'), 'the slack comes before the status cluster, which ends the row');
  const toggleRule = baseRule(' > .tool-call-row-toggle');
  assert.equal(toggleRule.get('grid-column'), '1 / -1', 'the toggle keeps its own box and spans every column');
  assert.equal(toggleRule.get('grid-template-columns'), 'subgrid', 'the toggle keeps its own box and spans every column');
  // Any direct child past the toggle and the path menu button (the file link, or a bare span a surface leaves in its place).
  const past = baseRule(' > :is(.tool-path-chip, .tool-path-text, .tool-call-approval-note)');
  assert.equal(past.get('grid-row'), '1');
  assert.equal(past.get('grid-column'), 'file');
  assert.equal(past.get('z-index'), '1');
  assert.equal(past.get('max-width'), '100%');
  const more = baseRule(' > .chat-path-more');
  assert.equal(more.get('grid-row'), '1');
  assert.equal(more.get('grid-column'), 'more');
  assert.equal(baseRule(' .tool-call-name').get('grid-column'), 'name');
  const summary = baseRule(' .tool-call-row-summary');
  assert.equal(summary.get('grid-column'), 'words');
  assert.equal(summary.get('max-width'), 'none');
  assert.equal(baseRule(' .tool-call-status-cluster').get('grid-column'), 'meta');
  assert.equal(baseRule(' .tool-call-main').get('display'), 'contents');
  assert.notEqual(toggleRule.get('display'), 'contents', 'the hover wash and the focus ring need the toggle\'s box');

  // The thinking view keeps its own placements, its hover time and its settled-icon rule.
  const MINIMAL = `${THINKING} .tool-call-row--minimal`;
  const thinking = (selector) => {
    const rules = css.rulesFor(selector);
    assert.ok(rules.length > 0, `no rule for ${selector}`);
    return new Map(rules.flatMap((rule) => rule.declarations));
  };
  const thinkingHeader = css.rulesFor(`${MINIMAL} .tool-call-row-header`);
  assert.ok(thinkingHeader.length > 0, 'the thinking header rule exists');
  ownGrid(thinkingHeader[0]);
  assert.match(new Map(thinkingHeader[0].declarations).get('grid-template-columns'), /\[meta\] auto minmax\(0, 1fr\)/, 'the status cluster still follows the words there');
  const chipRule = thinking(`${MINIMAL} .tool-path-chip`);
  assert.equal(chipRule.get('grid-column'), 'file');
  assert.equal(chipRule.get('max-width'), '100%');
  assert.equal(thinking(`${MINIMAL} .chat-path-more`).get('grid-column'), 'more');
  const nameRule = thinking(`${MINIMAL} .tool-call-name`);
  assert.equal(nameRule.get('grid-column'), 'name');
  assert.equal(nameRule.get('max-width'), '16em');
  assert.equal(thinking(`${MINIMAL} .tool-call-row-summary`).get('grid-column'), 'words');
  assert.equal(thinking(`${MINIMAL} .tool-call-status-cluster`).get('grid-column'), 'meta');
  assert.equal(thinking(`${MINIMAL}:not([data-tool-status="running"], [data-tool-status="executing"]) .tool-result-duration`).get('opacity'), '0');
  assert.equal(thinking(`${THINKING} .tool-call-file-settled .tool-call-file-icon`).get('display'), 'none');
  assert.equal(thinking(`${MINIMAL} .tool-call-file-icon`).get('grid-column'), 'icon');
});

test('no rule pairs an any-element :has() with an any-element subject, which restyled the whole document on every insertion (gate 2026-12-12)', () => {
  const { loadCascade } = require('./helpers/css-cascade');
  const argsOf = (selector) => {
    const out = [];
    for (let at = selector.indexOf(':has('); at !== -1; at = selector.indexOf(':has(', at + 5)) {
      let depth = 0; let end = at + 4;
      for (; end < selector.length; end += 1) { if (selector[end] === '(') depth += 1; else if (selector[end] === ')' && (depth -= 1) === 0) break; }
      let part = ''; depth = 0;
      for (const ch of selector.slice(at + 5, end)) { if (ch === '(') depth += 1; if (ch === ')') depth -= 1; if (ch === ',' && depth === 0) { out.push(part); part = ''; } else part += ch; }
      out.push(part);
    }
    return out;
  };
  // The element an argument looks for is its last compound; with its pseudo-classes taken off, it must still name
  // a class, id, attribute or tag (`:not(.a)` or `*` alone matches any element).
  const looksForAny = (arg) => {
    let depth = 0; let last = '';
    for (const ch of arg.trim()) { if (ch === '(') depth += 1; if (ch === ')') depth -= 1; if (depth === 0 && /[\s>+~]/.test(ch)) last = ''; else last += ch; }
    const named = last.replace(/::?[a-z-]+(\((?:[^()]|\([^()]*\))*\))?/g, '').replace(/^\*/, '');
    return named === '';
  };
  // Measured live: only a rule whose :has() looks for any element AND whose own subject is any element made each
  // insertion restyle the document; an any-element argument under a named subject (count rules) stayed cheap.
  const open = loadCascade().rulesMatching((rule) => looksForAny(rule.selector) && argsOf(rule.selector).some(looksForAny));
  assert.deepEqual(open.map((rule) => `${rule.sheet}: ${rule.selector}`), [], 'name the element a :has() looks for');
});

test('a path a surface shows without a chip still carries a class the header rule names', () => {
  const { JSDOM } = require('jsdom');
  const markup = utils.buildToolCallRowMarkup(
    buildCallRow('completed', { tool_name: 'write_file', input_json: '{"path":"Cargo.toml"}' }),
    [],
    { mode: 'untrusted-compact', pairedToolResultRow: buildResultRow({ tool_name: 'write_file', metadata: { diff: { additions: 3, deletions: 0 } } }) }
  );
  const header = new JSDOM(`<body>${markup}</body>`).window.document.querySelector('.tool-call-row-header');
  const past = [...header.children].slice(1);
  assert.ok(past.length > 0, 'the path follows the toggle');
  for (const child of past) assert.ok(child.matches('.tool-path-chip, .tool-path-text'), `named child: ${child.outerHTML}`);
});

// Row 239 F4. Chromium keeps ONE set of "what a :has() change may restyle": every class written after any
// :has() in any sheet. A row class there cost every row of a 1,000-call turn a restyle on each keystroke and
// streamed row. A rule keeps its :has() on the element it styles and reaches the children through a style query.
test('no :has() is followed by a class of a transcript row', () => {
  const { loadCascade } = require('./helpers/css-cascade');
  const ROW_CLASS = /\.(chat-row|tool-call-[\w-]+|tool-path-[\w-]+|tool-result-[\w-]+|status-dot|chat-path-more|reasoning-row-[\w-]+|turn-activity-[\w-]+)(?![\w-])/;
  // What each :has(...) of a selector leads to: the text after it, past the rest of its own compound. A
  // sibling (+ or ~) is left alone: it restyles the next row only (measured, 4 ms at 1,978 rows).
  const afterEachHas = (selector) => {
    const tails = [];
    for (let at = selector.indexOf(':has('); at !== -1; at = selector.indexOf(':has(', at + 1)) {
      let depth = 0;
      for (let i = at + 4; i < selector.length; i += 1) {
        if (selector[i] === '(') depth += 1;
        else if (selector[i] === ')') { depth -= 1; if (depth === 0) { tails.push(selector.slice(i + 1).replace(/^[^\s>+~]*/, '').trim()); break; } }
      }
    }
    return tails.filter((tail) => tail && !/^[+~]/.test(tail));
  };
  assert.deepEqual(afterEachHas('.a:has(> .b):hover > .chat-row'), ['> .chat-row']);
  assert.deepEqual(afterEachHas('.a:has(.b) + .chat-row'), []);
  assert.deepEqual(afterEachHas('.list:has(> .x) > .chat-row:has(.y)'), ['> .chat-row:has(.y)']);
  const offenders = loadCascade().rules.flatMap((rule) => rule.selectors
    .filter((selector) => afterEachHas(selector).some((tail) => ROW_CLASS.test(tail)))
    .map((selector) => `${rule.sheet}: ${selector}`));
  assert.deepEqual(offenders, []);
});

// A custom property inherits: one that a :has() raises on the row list restyles every element of the turn
// each time it flips (measured: 160 ms per now line shown or hidden at 1,978 rows, 7 ms as a sibling rule).
// The now line is the last row of a running turn, so the thought only looks after itself.
test('the live thought hides before a now line by a sibling rule, with no flag on the row list', () => {
  const { loadCascade, assertDeclares } = require('./helpers/css-cascade');
  const css = loadCascade();
  const flags = css.rulesMatching(/\.turn-row-list[^\s>+~]*:has\([^)]*\)[^\s>+~]*$/)
    .filter((rule) => rule.declarations.some(([name]) => name.startsWith('--')))
    .map((rule) => `${rule.sheet}: ${rule.selector}`);
  assert.deepEqual(flags, []);
  const LIST = '.chat-timeline[data-transcript-view="thinking"] .turn-row-list[data-turn-live="true"]';
  const TAIL = '.chat-row[data-row-kind="reasoning"]:has(.reasoning-row-block[data-reasoning-live-tail="true"])';
  const NOW = '.chat-row[data-row-kind="now_line"]';
  assertDeclares(css, `${LIST} > ${TAIL}:has(~ ${NOW})`, { display: 'none' }, { at: null });
});

test('a squeezed file row keeps its file name, and under RTL the link stays spaced from the verb', () => {
  const css = require('./helpers/css-cascade').loadCascade();
  const THINKING = '.chat-timeline[data-transcript-view="thinking"] .turn-row-list';
  const HEADER = '.tool-call-row--minimal .tool-call-row-header';
  const PAST = ':has(> .tool-path-chip, > .tool-path-text, > .tool-call-approval-note)';
  for (const selector of [`${HEADER}${PAST}`, `${THINKING} ${HEADER}`]) {
    assert.match(css.values(selector, 'grid-template-columns').join(' '), /\[file\] minmax\(auto, max-content\)/, selector);
  }
  assert.deepEqual(css.values(`${HEADER}.tool-call-row-header > :is(.tool-path-chip, .tool-path-text, .tool-call-approval-note)`, 'min-width'), ['7ch']);
  // The link reads left to right under RTL (foundation.css), so the gap is the verb's: a margin on the link would fall on its far side.
  const margins = (selector) => css.values(selector, 'margin-inline-end').concat(css.values(selector, 'margin-inline-start'));
  assert.deepEqual(margins(`${HEADER}.tool-call-row-header .tool-call-name`), ['var(--space-2)']);
  assert.deepEqual(margins(`${HEADER}.tool-call-row-header > :is(.tool-path-chip, .tool-path-text, .tool-call-approval-note)`), []);
  assert.deepEqual(margins(`${THINKING} .tool-call-row--minimal .tool-path-chip`), []);
});
