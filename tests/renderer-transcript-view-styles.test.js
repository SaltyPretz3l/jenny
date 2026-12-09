// Transcript views: the answers stylesheet rules in styles/chat-thread-rail.css,
// matched against REAL row markup (legacy article shell, modern row list,
// reasoning renderer) with querySelectorAll. The headless harness loads no
// stylesheet, so this is where selector reach is proven; layout stays an
// owner real-app gate.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const { createTurnShellRenderer } = require('../renderer/chat/renderer-turn-shell');
const { createTurnRowListUtils } = require('../renderer/chat/renderer-turn-row-list-utils');
const {
  clearReasoningStreamStateCache,
  createReasoningV2Renderer,
} = require('../renderer/chat/renderer-transcript-reasoning-v2');
const {
  ThinkingPanelController,
  groupReasoningByPhase,
  shouldShowThinkingToggle,
} = require('../renderer/chat/chat-thinking-utils');
const { escapeHtml } = require('../renderer/shared/string-utils');

const railCss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chat-thread-rail.css'), 'utf8');
const railRules = [...railCss.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map((match) => ({ selector: match[1].trim().replace(/\s+/g, ' '), body: match[2].replace(/\s+/g, ' ').trim() }));

/** The one rail rule whose selector contains `needle` and whose body contains `declaration`. */
function railRule(needle, declaration) {
  const hits = railRules.filter((rule) => rule.selector.includes(needle) && rule.body.includes(declaration));
  assert.equal(hits.length, 1, `exactly one rule for ${needle} { ${declaration} }`);
  return hits[0].selector;
}

test.beforeEach(() => clearReasoningStreamStateCache());

function makeReasoningRenderer() {
  return createReasoningV2Renderer({
    escapeHtml,
    groupReasoningByPhase,
    getReasoningEntries: (message) => (message?.reasoning?.entries || []),
    renderMarkdown: (s) => `<p>${escapeHtml(s)}</p>`,
    renderStreamingMarkdownUnits: (s) => ({ html: `<p>${escapeHtml(s)}</p>` }),
    shouldShowThinkingToggle,
    thinkingController: new ThinkingPanelController(),
  });
}

function reasoningMessage(id, live) {
  const status = live ? 'streaming' : 'complete';
  return {
    id,
    role: 'assistant',
    status,
    reasoning: { source: 'provider', status, entries: [{ id: `${id}-r1`, text: 'Weighing the options.' }] },
  };
}

function reasoningWidget(renderer, id, live, transcriptView) {
  return renderer.renderThinkingWidget(reasoningMessage(id, live), live ? id : '', { transcriptView });
}

function timelineDocument(view, innerHtml) {
  return new JSDOM(`<div class="chat-timeline" data-transcript-view="${view}">${innerHtml}</div>`).window.document;
}

const matchedArticleIds = (document, selector) => [...document.querySelectorAll(selector)]
  .map((node) => node.closest('article').id);

/* ── TV-5: the legacy article path (per-session row-model rollback) ── */

function legacyAndModernTimeline(view) {
  const renderer = makeReasoningRenderer();
  const shell = createTurnShellRenderer({ escapeHtml });
  const legacy = (id, live) => `<article class="chat-entry assistant" id="${id}">${
    shell.buildAssistantContentShell(id, reasoningWidget(renderer, id, live, view))}</article>`;
  const modern = (id, live) => {
    const rowList = createTurnRowListUtils({
      escapeHtml,
      buildRowBodyMarkup: () => reasoningWidget(renderer, id, live, view),
    });
    const rows = [{ row_id: `row:${id}`, turn_id: id, kind: 'reasoning' }];
    return `<article class="chat-entry assistant" id="${id}">${
      rowList.buildTurnRowListMarkup(rows, [], { turnPhase: live ? 'thinking' : 'done', turnLive: live })}</article>`;
  };
  return timelineDocument(view, [
    legacy('legacy-settled', false),
    legacy('legacy-live', true),
    modern('modern-settled', false),
    modern('modern-live', true),
  ].join(''));
}

test('answers: the legacy stack rule hides a settled legacy stack and never reaches modern reasoning rows', () => {
  const selector = railRule('.reasoning-row-stack:not(', 'display: none');
  const document = legacyAndModernTimeline('answers');
  assert.equal(document.querySelectorAll('.reasoning-row-stack').length, 4, 'every fixture renders a stack');
  assert.ok(document.querySelector('#legacy-live [data-reasoning-live-tail="true"]'), 'the legacy live fixture streams');
  assert.ok(!document.querySelector('#legacy-settled .chat-row[data-row-kind]'), 'the legacy shell row carries no row kind');
  assert.deepEqual(matchedArticleIds(document, selector), ['legacy-settled']);
});

test('answers: the disabled header drops panel and caret on the legacy path, which has no data-turn-live', () => {
  const panelSelector = railRule('.reasoning-row-header:disabled ~ .reasoning-row-panel', 'display: none');
  const document = legacyAndModernTimeline('answers');
  assert.ok(!document.querySelector('#legacy-live [data-turn-live]'), 'the legacy list has no live-turn marker');
  const header = document.querySelector('#legacy-live .reasoning-row-header');
  assert.equal(header.disabled, true, 'the answers header renders disabled');
  const matched = [...document.querySelectorAll(panelSelector)];
  const legacyLive = matched.filter((node) => node.closest('article').id === 'legacy-live');
  assert.deepEqual(
    legacyLive.map((node) => node.className.split(' ')[0]).sort(),
    ['reasoning-row-caret', 'reasoning-row-panel'],
    'the live legacy line keeps only its header text'
  );
  assert.ok(matched.every((node) => /^reasoning-row-(panel|caret)\b/.test(node.className)), 'nothing else hides');

  // Thinking renders an enabled toggle: neither rule reaches it.
  const thinking = legacyAndModernTimeline('thinking');
  assert.equal(thinking.querySelectorAll(panelSelector).length, 0);
  assert.equal(thinking.querySelectorAll(railRule('.reasoning-row-stack:not(', 'display: none')).length, 0);
});

/* ── TV-16 / TV-7e: hidden-row sibling spacing ── */

function answersThreadDocument({ view = 'answers', live = false, doubleReasoning = false } = {}) {
  const rowList = createTurnRowListUtils({
    escapeHtml,
    buildRowBodyMarkup: (row) => `<div>${escapeHtml(row.kind)}</div>`,
  });
  const kinds = [
    ...(doubleReasoning ? [['r0', 'reasoning']] : []),
    ['r1', 'reasoning'], ['t1', 'assistant_text'], ['r2', 'reasoning'], ['t2', 'assistant_text'],
    ['r3', 'reasoning'], ['s1', 'tool_step'], ['r4', 'reasoning'], ['s2', 'tool_step'],
  ];
  if (doubleReasoning) {
    kinds.splice(kinds.findIndex(([id]) => id === 't2'), 0, ['r2b', 'reasoning']);
    kinds.splice(kinds.findIndex(([id]) => id === 's1'), 0, ['r3b', 'reasoning']);
  }
  const rows = kinds.map(([id, kind]) => ({ row_id: id, turn_id: 'turn-1', kind }));
  return timelineDocument(view, `
    <div class="chat-thread-node chat-thread-node-nested">
      <div class="chat-thread-node-row">
        <button class="chat-thread-toggle" type="button"></button>
        <div class="chat-thread-node-article">
          <article class="chat-entry assistant">${rowList.buildTurnRowListMarkup(rows, [], { turnPhase: live ? 'thinking' : 'done', turnLive: live })}</article>
        </div>
      </div>
    </div>`);
}

const matchedRowIds = (document, selector) => [...document.querySelectorAll(selector)]
  .map((node) => node.closest('.chat-row').getAttribute('data-row-id').split(':').pop());

test('answers: the rows after hidden reasoning rows get the gap their visible neighbours call for', () => {
  const leadingGap = railRule('[data-row-kind="reasoning"]:first-child + .chat-row', 'margin-block-start: 0');
  const proseGap = railRule(
    '[data-row-kind="reasoning"] + .chat-row[data-row-kind="assistant_text"]',
    'margin-block-start: var(--space-4)'
  );
  const clusterGap = railRule(
    '[data-row-kind="reasoning"] + .chat-row:not([data-row-kind="assistant_text"])',
    'margin-block-start: var(--tl-cluster-gap)'
  );
  const settled = answersThreadDocument();
  assert.equal(settled.querySelectorAll('.chat-row-node-dot').length, 0, 'rows render no gutter dot');
  assert.deepEqual(matchedRowIds(settled, leadingGap), ['t1'], 'the first visible row keeps the list top edge');
  assert.deepEqual(matchedRowIds(settled, proseGap), ['t2'], 'prose after hidden reasoning after prose keeps the paragraph gap');
  assert.deepEqual(matchedRowIds(settled, clusterGap), ['s1'], 'machinery after hidden reasoning after prose keeps the cluster break');

  // The live turn shows its reasoning lines, and the other views hide nothing.
  const live = answersThreadDocument({ live: true });
  assert.ok(live.querySelector('.turn-row-list[data-turn-live="true"]'), 'the live fixture carries the live-turn marker');
  for (const document of [live, answersThreadDocument({ view: 'thinking' })]) {
    for (const selector of [leadingGap, proseGap, clusterGap]) {
      assert.equal(document.querySelectorAll(selector).length, 0, selector);
    }
  }
});

for (const [label, id, property, value, needle] of [
  ['leading gap', 't1', 'margin-block-start', '0',
    '[data-row-kind="reasoning"]:first-child + [data-row-kind="reasoning"].chat-row + .chat-row'],
  ['prose gap', 't2', 'margin-block-start', 'var(--space-4)',
    '[data-row-kind="assistant_text"] + .chat-row[data-row-kind="reasoning"] + [data-row-kind="reasoning"].chat-row + .chat-row[data-row-kind="assistant_text"]'],
  ['cluster gap', 's1', 'margin-block-start', 'var(--tl-cluster-gap)',
    '[data-row-kind="assistant_text"] + .chat-row[data-row-kind="reasoning"] + [data-row-kind="reasoning"].chat-row + .chat-row:not([data-row-kind="assistant_text"])'],
]) {
  test(`answers: two hidden reasoning rows preserve the ${label}`, () => {
    const settled = answersThreadDocument({ doubleReasoning: true });
    // Cascade stand-in: highest specificity wins, then source order (stable sort).
    const specificity = (selector) => Math.max(...selector.split(',').map((compound) => (
      compound.replace(/::[\w-]+/g, '').match(/\.[\w-]+|\[[^\]]*\]|:(?!not\()[\w-]+/g) || []).length));
    const resolvedValue = (document) => {
      const row = [...document.querySelectorAll('.chat-row')]
        .find((node) => node.getAttribute('data-row-id').split(':').pop() === id);
      const rule = railRules.filter((candidate) => candidate.body.includes(`${property}:`)
        && row.matches(candidate.selector))
        .sort((a, b) => specificity(a.selector) - specificity(b.selector)).at(-1);
      return rule?.body.match(new RegExp(`${property}:\\s*([^;]+)`))?.[1];
    };
    assert.equal(resolvedValue(settled), value, `${label} after two hidden reasoning rows`);
    assert.equal(resolvedValue(settled), resolvedValue(answersThreadDocument()), 'same as one hidden row');
    const selector = railRule(needle, `${property}: ${value}`);
    assert.deepEqual(matchedRowIds(settled, selector), [id]);
    for (const document of [
      answersThreadDocument({ doubleReasoning: true, live: true }),
      answersThreadDocument({ doubleReasoning: true, view: 'thinking' }),
      answersThreadDocument({ doubleReasoning: true, view: 'everything' }),
    ]) {
      assert.equal(document.querySelectorAll(selector).length, 0, selector);
    }
  });
}

/* ── Row 206 C2 / C10: the heading, a run line and finished thinking are one quiet shape outside Answers ── */

const toolCallUtils = require('../renderer/chat/tool-call-utils');

const NOT_ANSWERS = '.chat-timeline:not([data-transcript-view="answers"])';
const THINKING = '.chat-timeline[data-transcript-view="thinking"]';
const parseRules = (css) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map((match) => ({ selector: match[1].trim().replace(/\s+/g, ' '), body: match[2].replace(/\s+/g, ' ').trim() }));
const machineryRules = parseRules(fs.readFileSync(path.join(__dirname, '..', 'styles', 'chat-machinery.css'), 'utf8'));

/** The one machinery rule whose selector contains `needle` and body `declaration`; every part of it starts with `scope`. */
function quietRule(needle, declaration, scope = THINKING) {
  const hits = machineryRules.filter((rule) => rule.selector.includes(needle) && rule.body.includes(declaration));
  assert.equal(hits.length, 1, `exactly one rule for ${needle} { ${declaration} }`);
  assert.ok(hits[0].selector.split(',').every((part) => part.trim().startsWith(scope)), `${needle} is scoped to ${scope}`);
  return hits[0].selector;
}

function recordMarkup() {
  const steps = [
    { tool: 'edit_file', status: 'completed', lines: { additions: 2, deletions: 1 } },
    { tool: 'run_command', status: 'errored', isError: true },
    { tool: 'run_command', status: 'denied' },
  ];
  const toggle = (inner) => `<div class="tool-run-row"><div class="tool-run-toggle">${inner}</div></div>`;
  const heading = `<div class="chat-row" data-row-kind="work_ledger" data-ledger-drawn="true"><div class="tool-run-row work-ledger"><div class="tool-run-toggle">${
    toolCallUtils.buildWorkLedgerToggleInner(toolCallUtils.summarizeWorkLedger(steps, { live: false }))}</div></div></div>`;
  const list = `<div class="turn-row-list">${heading}${toggle(toolCallUtils.buildToolRunToggleInner(toolCallUtils.summarizeToolRun(steps, 'ledger'), { scope: 'ledger' }))}</div>`;
  return {
    thinking: timelineDocument('thinking', list),
    everything: timelineDocument('everything', list),
    answers: timelineDocument('answers', `<div class="turn-row-list">${toggle(toolCallUtils.buildToolRunToggleInner(toolCallUtils.summarizeToolRun(steps)))}</div>`),
  };
}

test('thinking: the heading and a run line are the words, then the chevron, with no dot; Answers keeps its dot and its layout', () => {
  const { thinking, everything, answers } = recordMarkup();
  assert.equal(thinking.querySelectorAll('.tool-run-toggle').length, 2);
  assert.equal(thinking.querySelectorAll('.status-dot').length, 0, 'no leading dot under the heading');
  assert.equal(answers.querySelectorAll('.status-dot').length, 1, 'an Answers run keeps its dot');
  const chevronAfterWords = quietRule('.tool-call-status-cluster', 'flex-direction: row-reverse');
  assert.equal(thinking.querySelectorAll(chevronAfterWords).length, 2, 'the heading and the run line');
  assert.equal(answers.querySelectorAll(chevronAfterWords).length, 0);
  assert.equal(everything.querySelectorAll(chevronAfterWords).length, 0, 'Everything keeps its layout');
  assert.match(machineryRules.find((rule) => rule.selector === chevronAfterWords).body, /margin-inline-start: 0/);
  const sentence = quietRule('.tool-run-row .tool-run-summary', 'flex: 0 1 auto');
  assert.equal(thinking.querySelectorAll(sentence).length, 2);
  assert.equal(answers.querySelectorAll(sentence).length, 0);
  const time = quietRule('.tool-run-row .tool-result-duration', 'opacity: 0');
  assert.equal(answers.querySelectorAll(time).length, 0, 'Answers shows its time as before');
  assert.equal(everything.querySelectorAll(time).length, 0, 'and so does Everything');
  assert.equal(machineryRules.filter((rule) => rule.selector.includes('.tool-run-row') && /visibility:\s*hidden/.test(rule.body)).length, 0, 'opacity, not visibility, so screen readers keep the time');
  assert.equal(answers.querySelectorAll('.tool-run-notrun').length, 0, 'an Answers run says no not-run words');
  assert.match(answers.querySelector('.tool-run-summary').textContent, /ran 2 commands/i, 'and counts every step, as it did');
});

test('thinking: the sentence is one line that ends in an ellipsis; lines changed, failures and not-run words are never cut', () => {
  const base = machineryRules.filter((rule) => rule.selector.split(',').some((part) => part.trim() === '.tool-run-summary'));
  assert.ok(base.some((rule) => /white-space: nowrap/.test(rule.body) && /text-overflow: ellipsis/.test(rule.body)), 'the base summary cuts with an ellipsis');
  assert.equal(machineryRules.filter((rule) => /\.work-ledger\b[^,]*\.tool-run-summary/.test(rule.selector) && /white-space: normal/.test(rule.body)).length, 0, 'the heading no longer wraps');
  assert.equal(machineryRules.filter((rule) => rule.selector.includes('.work-ledger-lead') || rule.selector.includes('.work-ledger-sep')).length, 0);
  const { thinking, everything, answers } = recordMarkup();
  for (const [cls, detail] of [['tool-run-lines', 'flex: none'], ['tool-run-notrun', 'flex: none']]) {
    const selector = quietRule(`.${cls}`, detail, NOT_ANSWERS);
    assert.equal(thinking.querySelectorAll(selector).length >= 2, true, cls);
    assert.equal(everything.querySelectorAll(selector).length >= 2, true, `${cls} is styled wherever the heading draws it`);
    assert.equal(answers.querySelectorAll(selector).length, 0, cls);
  }
  assert.ok(machineryRules.some((rule) => rule.selector.split(',').some((part) => part.trim() === '.tool-run-failed') && /flex: none/.test(rule.body)));
  // Tones: lines changed use the status colours, and only a timeout reads in the warning tone.
  assert.ok(machineryRules.some((rule) => rule.selector.includes('.tool-run-lines-add') && rule.body.includes('color: var(--tl-status-ok)')));
  assert.ok(machineryRules.some((rule) => rule.selector.includes('.tool-run-lines-del') && rule.body.includes('color: var(--tl-status-error)')));
  assert.ok(machineryRules.some((rule) => rule.selector.includes('[data-not-run="timedOut"]') && rule.body.includes('color: var(--tl-status-warn)')));
});

test('Answers: no rule that reaches an Answers run row reorders it, hides its dot or its time, or pulls it left', () => {
  const { answers } = recordMarkup();
  const nodes = [...answers.querySelectorAll('.tool-run-toggle, .tool-run-toggle > *, .tool-call-status-cluster > *')];
  assert.ok(nodes.length > 4);
  for (const rule of machineryRules) {
    if (!nodes.some((node) => { try { return node.matches(rule.selector); } catch (_error) { return false; } })) continue;
    assert.doesNotMatch(rule.body, /row-reverse|visibility|display: none|margin-inline-start: calc\(-1/, rule.selector);
  }
});

test('a turn whose heading is not drawn yet takes no room; the rule is for the heading row alone', () => {
  const selector = railRule('[data-row-kind="work_ledger"][data-ledger-drawn="false"]', 'display: none');
  const document = timelineDocument('thinking', '<div class="chat-row" data-row-kind="work_ledger" data-ledger-drawn="false"></div>'
    + '<div class="chat-row" data-row-kind="work_ledger" data-ledger-drawn="true"></div><div class="chat-row" data-row-kind="tool_run"></div>');
  assert.equal(document.querySelectorAll(selector).length, 1);
  assert.equal(timelineDocument('everything', '<div class="chat-row" data-row-kind="work_ledger" data-ledger-drawn="false"></div>').querySelectorAll(selector).length, 0, 'Everything shows its heading from the first step');
});

test('finished thinking is one muted line: the name is hidden and the chevron follows the words; a live thought and Answers are untouched', () => {
  const renderer = makeReasoningRenderer();
  const view = (name, live, transcriptView) => timelineDocument(transcriptView, `<div class="turn-row-list">${reasoningWidget(renderer, name, live, transcriptView)}</div>`);
  const settled = view('settled', false, 'thinking');
  assert.ok(settled.querySelector('.reasoning-row-block[data-reasoning-status="complete"] .reasoning-row-name'), 'the fixture renders a finished thought with a name');
  for (const [needle, declaration] of [
    ['.reasoning-row-name', 'display: none'],
    ['.reasoning-row-main', 'flex: 0 1 auto'],
    ['.reasoning-row-status-cluster', 'row-reverse'],
  ]) {
    const selector = machineryRules.filter((rule) => rule.selector.includes('[data-reasoning-status="complete"]') && rule.selector.includes(needle) && rule.body.includes(declaration));
    assert.equal(selector.length, 1, `${needle} { ${declaration} }`);
    assert.ok(selector[0].selector.split(',').every((part) => part.trim().startsWith(`${THINKING} .turn-row-list `)), 'inside the row list, in the Thinking view');
    assert.ok(settled.querySelectorAll(selector[0].selector).length >= 1, `${needle} reaches a finished thought`);
    assert.equal(view('live', true, 'thinking').querySelectorAll(selector[0].selector).length, 0, 'a live thought is not touched');
    assert.equal(view('answers', false, 'answers').querySelectorAll(selector[0].selector).length, 0, 'Answers is not touched');
    assert.equal(view('everything', false, 'everything').querySelectorAll(selector[0].selector).length, 0, 'Everything keeps the name, which carries the time');
  }
});

test('tool-run row audit: no state-gated flicker in Thinking, full hover/focus width, uniform line gap, reduced motion, RTL counts', () => {
  // Thinking summary stays muted in every state (live, waiting, ok, failed) so sequential tool calls never flicker.
  assert.equal(
    machineryRules.filter((rule) => rule.selector.includes('[data-tool-run-state="ok"]') && rule.selector.includes('.tool-run-summary')).length,
    0,
    'Thinking summary color must not gate on data-tool-run-state="ok"'
  );
  quietRule('.tool-run-row .tool-run-summary', 'color: var(--text-muted)');
  quietRule('.tool-run-row .tool-run-toggle:hover .tool-run-summary', 'color: var(--text-secondary)');
  quietRule('.tool-run-row .tool-run-toggle:focus-visible .tool-run-summary', 'color: var(--text-secondary)');
  quietRule('.tool-run-row .tool-run-toggle', 'width: calc(100% + var(--space-3))');
  quietRule('.tool-run-row .tool-run-toggle:hover .tool-result-duration', 'opacity: 1');
  quietRule('.tool-run-row .tool-run-toggle:focus-visible .tool-result-duration', 'opacity: 1');
  assert.ok(machineryRules.some((rule) => rule.selector === '.tool-run-summary' && rule.body.includes('transition: color var(--transition-fast)')));
  assert.ok(machineryRules.some((rule) => rule.selector.includes('.tool-run-toggle:hover .tool-run-summary') && rule.selector.includes('.tool-run-toggle:focus-visible .tool-run-summary') && rule.body.includes('color: var(--text-primary)')));
  const linesRule = machineryRules.find((rule) => rule.selector.includes('.tool-run-lines') && rule.body.includes('flex: none'));
  assert.ok(linesRule && !linesRule.body.includes('margin-inline-start'), 'column-gap owns spacing before .tool-run-lines');
  const machineryCss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'chat-machinery.css'), 'utf8');
  const reducedBlocks = [...machineryCss.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');
  assert.match(reducedBlocks, /\.tool-run-summary,/);
  assert.match(reducedBlocks, /\.tool-run-row \.tool-result-duration,/);
  const foundationCss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'foundation.css'), 'utf8');
  const rtlBlock = /\[dir="rtl"\] :is\(([\s\S]*?)\)\s*\{\s*direction:\s*ltr;/.exec(foundationCss);
  assert.ok(rtlBlock, 'RTL LTR-isolation block exists in foundation.css');
  assert.match(rtlBlock[1], /\.tool-run-lines\b/);
  assert.match(rtlBlock[1], /\.tool-call-line-counts\b/);
});
