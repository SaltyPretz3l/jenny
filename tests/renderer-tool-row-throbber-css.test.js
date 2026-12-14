const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');
const toolCallUtils = require('../renderer/chat/tool-call-utils');
const { escapeHtml } = require('../shared/string-utils');
const { createTranscriptToolCallRenderer } = require('../renderer/chat/renderer-transcript-tool-calls');
const { createTurnRowToolRenderUtils } = require('../renderer/chat/renderer-turn-row-tool-render-utils');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

// Every running tool row breathes its leading dot (the row throbber), not only
// the file rows that also breathe their icon. jsdom runs no author cascade, so
// the rule's own selector list is matched against the real row markup.
const css = loadCascade();
// The row-throbber rule is the one that breathes the tool rows' status dots; the Answers run row's selector finds it.
const ROW_THROBBER_RULE = (() => {
  const rules = css.rulesFor('.tool-run-row[data-tool-run-state="live"] > .tool-run-toggle > .status-dot', { at: null })
    .filter((rule) => rule.declarations.some(([prop, value]) => prop === 'animation' && value.startsWith('tool-call-running-breathe')));
  assert.equal(rules.length, 1, 'the row-throbber rule should exist, once');
  return rules[0];
})();
const ROW_THROBBER_SELECTOR = ROW_THROBBER_RULE.selector;

function firstDot(markup) {
  const dom = new JSDOM(`<!doctype html><body>${markup}</body>`);
  return dom.window.document.querySelector('.status-dot');
}

function minimalRow(toolName, input, state) {
  return createTurnRowToolRenderUtils({ escapeHtml, getNow: () => 10_000 }).buildToolCallRowMarkup({
    row_id: `row-${toolName}`,
    turn_id: 'turn-throbber',
    primary_message_id: `message-${toolName}`,
    payload: { tool_call_id: `call-${toolName}`, tool_name: toolName, input, state, running_started_at_ms: 5_000 },
  }, [], { sessionId: 'session-throbber' });
}

for (const [toolName, input] of [
  ['create_artifact', { title: 'Fib helper', content: 'print(1)' }],
  ['run_temp_script', { language: 'python', script: 'print(1)' }],
  ['run_command', { command: 'npm test' }],
  ['write_file', { path: 'notes.md', content: '# Notes' }],
]) {
  test(`a running ${toolName} row breathes its dot; a settled one does not`, () => {
    assert.equal(firstDot(minimalRow(toolName, input, 'running')).matches(ROW_THROBBER_SELECTOR), true);
    assert.equal(firstDot(minimalRow(toolName, input, 'completed')).matches(ROW_THROBBER_SELECTOR), false);
  });
}

test('a running classic tool block breathes its header dot', () => {
  const message = {
    id: 'tool-use-script', role: 'assistant', kind: 'tool_use',
    tool_call: { call_id: 'call-script', tool_name: 'run_temp_script', input: { script: 'print(1)' }, status: 'running' },
  };
  const markup = createTranscriptToolCallRenderer({ escapeHtml, toolCallUtils }).renderToolCallBlock(message, [message], {});
  assert.equal(firstDot(markup).matches(ROW_THROBBER_SELECTOR), true);
});

test('a live Answers tool run breathes its summary dot; a finished run does not', () => {
  const runMarkup = (state) => `<div class="tool-run-row" data-tool-run-state="${toolCallUtils.toolRunState({ live: state === 'live' })}">`
    + `<div class="tool-run-toggle">${toolCallUtils.buildToolRunToggleInner({ live: state === 'live', liveLabel: 'Running a script', sentence: 'Ran a script' })}</div></div>`;
  assert.equal(firstDot(runMarkup('live')).matches(ROW_THROBBER_SELECTOR), true);
  assert.equal(firstDot(runMarkup('ok')).matches(ROW_THROBBER_SELECTOR), false);
});

test('reduced motion stills every row-throbber dot', () => {
  assert.ok(ROW_THROBBER_RULE.selectors.length > 0);
  for (const selector of ROW_THROBBER_RULE.selectors) {
    assertDeclares(css, selector, { animation: 'none' }, { at: '(prefers-reduced-motion: reduce)' });
  }
});

test('under the steps heading neither the heading nor a run line has a dot to breathe', () => {
  const steps = [{ tool: 'run_command', status: 'completed' }, { tool: 'run_command', status: 'running', label: 'Running a script', startedAtMs: 1000 }];
  const dom = new JSDOM(`<!doctype html><body><div class="tool-run-row work-ledger"><div class="tool-run-toggle">${
    toolCallUtils.buildWorkLedgerToggleInner(toolCallUtils.summarizeWorkLedger(steps, { live: true, startedAtMs: 1000 }))}</div></div>`
    + `<div class="tool-run-row" data-tool-run-state="live"><div class="tool-run-toggle">${
      toolCallUtils.buildToolRunToggleInner(toolCallUtils.summarizeToolRun(steps), { scope: 'ledger' })}</div></div></body>`);
  assert.equal(dom.window.document.querySelectorAll('.status-dot').length, 0);
  assert.equal(dom.window.document.querySelectorAll('.shimmer-active').length, 0, 'the sentence does not shimmer when a step runs');
});
