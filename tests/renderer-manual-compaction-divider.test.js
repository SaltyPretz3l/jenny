// A manual compaction (/compact, the meter's Compact now) has no turn: its
// "Context compacted" divider is projected from the session summary's
// compaction_context into the turn that ends at the snapshot's boundary
// message (renderer-manual-compaction-divider.js, wired in hydration).
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const {
  resolveManualCompaction,
  appendManualCompactionRow,
} = require('../renderer/chat/renderer-manual-compaction-divider');
const { createTranscriptThinkingRenderer } = require('../renderer/chat/renderer-transcript-thinking');
const {
  createPipelineHarness,
  withWindowGlobals,
  createRenderDom,
} = require('./helpers/render-pipeline-test-harness');

const SESSION_ID = 'session-source';

function manualContext(overrides = {}) {
  return {
    origin: 'manual', created_at: '2026-10-20T12:50:23.929Z', strategy: 'full',
    tokens_before: 23666, tokens_after: 2273, boundary_message_id: 'a1', boundary_message_count: 2,
    ...overrides,
  };
}

function stateWith(context) {
  return { sessions: [{ id: SESSION_ID, compaction_context: context }] };
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

test('only a manual snapshot with a boundary id resolves a divider', () => {
  assert.equal(resolveManualCompaction(stateWith(manualContext({ origin: 'automatic' })), SESSION_ID), null);
  assert.equal(resolveManualCompaction(stateWith(manualContext({ boundary_message_id: '' })), SESSION_ID), null);
  assert.equal(resolveManualCompaction(stateWith(null), SESSION_ID), null);
  assert.equal(resolveManualCompaction(stateWith(manualContext()), 'other-session'), null);

  const divider = resolveManualCompaction(stateWith(manualContext()), SESSION_ID);
  assert.equal(divider.boundaryMessageId, 'a1');
  assert.deepEqual({ ...divider.contextCompacted }, {
    strategy: 'full', phase: 'manual', tokensBefore: 23666, tokensAfter: 2273,
    summaryStatus: 'created', summaryPersisted: true, occurredAt: '2026-10-20T12:50:23.929Z',
    targetMet: true, summarySourceDroppedMessages: 0, summaryExcerpt: '',
  });
  assert.notEqual(
    resolveManualCompaction(stateWith(manualContext({ tokens_after: 2000 })), SESSION_ID).key,
    divider.key,
    'a new compaction at the same boundary changes the key',
  );
});

test('a manual divider carries the small-window note, the dropped count and the remembered summary', () => {
  // Row 230 audit M2: Compact now showed no Summary tray and never said the window was too small.
  const { rememberSummaryExcerpt } = require('../renderer/chat/renderer-manual-compaction-divider');
  const context = manualContext({ target_met: false, summary_source_dropped_messages: 3 });
  rememberSummaryExcerpt(SESSION_ID, { summary_excerpt: '## Goal\nShip it.', tokens_before: 23666, tokens_after: 2273 });

  const divider = resolveManualCompaction(stateWith(context), SESSION_ID);
  assert.equal(divider.contextCompacted.targetMet, false);
  assert.equal(divider.contextCompacted.summarySourceDroppedMessages, 3);
  assert.equal(divider.contextCompacted.summaryExcerpt, '## Goal\nShip it.');

  // A later compaction with other counts does not borrow the old summary.
  const other = resolveManualCompaction(stateWith(manualContext({ tokens_after: 1000 })), SESSION_ID);
  assert.equal(other.contextCompacted.summaryExcerpt, '');
});

test('the divider row joins only the boundary turn, at its end, without touching the cached rows', () => {
  const divider = resolveManualCompaction(stateWith(manualContext()), SESSION_ID);
  const rows = Object.freeze([
    { kind: 'user_bubble', render_message_id: 'u1' },
    { kind: 'assistant_text', render_message_id: 'a1' },
  ]);
  assert.equal(appendManualCompactionRow(rows, { turn_id: 't0', source_message_ids: ['u0', 'a0'] }, divider), rows);
  assert.equal(appendManualCompactionRow(rows, { turn_id: 't1', source_message_ids: ['u1', 'a1'] }, null), rows);

  const next = appendManualCompactionRow(rows, { turn_id: 't1', source_message_ids: ['u1', 'a1'] }, divider);
  assert.notEqual(next, rows);
  assert.equal(next.length, 3);
  const row = next[2];
  assert.equal(row.kind, 'system_notice');
  assert.equal(row.turn_id, 't1');
  assert.equal(row.render_message_id, 'a1', 'renders in the article of the turn\'s last reply');
  assert.equal(row.primary_message_id, 'manual-compaction:a1', 'never a real message id');
  assert.equal(row.payload.subkind, 'context_compacted');

  const userOnly = [{ kind: 'user_bubble', render_message_id: 'u1' }];
  assert.equal(appendManualCompactionRow(userOnly, { turn_id: 't1', source_message_ids: ['u1', 'a1'] }, divider), userOnly,
    'no reply article to join: no divider');
});

test('a manual entry reads as asked for by you, saved for future turns', () => {
  const renderer = createTranscriptThinkingRenderer({ escapeHtml });
  const divider = resolveManualCompaction(stateWith(manualContext()), SESSION_ID);
  const html = renderer.renderContextCompactedNotice({ id: 'manual-compaction:a1', context_compacted: divider.contextCompacted });
  const document = new JSDOM(html).window.document;
  assert.equal(document.querySelector('.context-compacted-notice-label').textContent, 'Context compacted');
  assert.match(document.querySelector('.context-compacted-notice-status').textContent, /23\.7k → 2\.3k \(−90%\)/);
  assert.match(rowValue(document, 'When').textContent, /^.+ · You asked$/);
  assert.equal(rowValue(document, 'Tokens').textContent, '23,666 → 2,273 · saved 90%');
  assert.equal(rowValue(document, 'Result').textContent, 'Summarized and saved for future turns');
  assert.doesNotMatch(html, /for this request|Compacted on request/);
});

test('the rendered timeline shows the divider after the boundary reply and drops it when the snapshot is not manual', (t) => {
  const dom = createRenderDom();
  const { pipeline, state } = createPipelineHarness({
    dom,
    visibleMessages: [
      { id: 'u1', role: 'user', content: 'Compact me', status: 'complete', timestamp: '2026-10-20T12:49:00.000Z' },
      { id: 'a1', role: 'assistant', content: 'Manual divider reply marker.', status: 'complete',
        finalizedAt: '2026-10-20T12:49:05.000Z', timestamp: '2026-10-20T12:49:05.000Z' },
    ],
    rowModelEnabled: true,
    callbacks: { renderContextCompactedNotice: createTranscriptThinkingRenderer({ escapeHtml }).renderContextCompactedNotice },
  });
  state.ui.chatTimelineRowModelBySession.set(SESSION_ID, true);
  t.after(() => { pipeline.dispose?.(); });

  withWindowGlobals(dom, () => {
    const timeline = () => dom.window.document.getElementById('timeline');
    pipeline.renderMessages({});
    assert.equal(timeline().querySelector('.context-compacted-notice'), null);

    // The summary refresh after a saved /compact changes no message.
    state.sessions = [{ id: SESSION_ID, compaction_context: manualContext() }];
    pipeline.renderMessages({});
    const notice = timeline().querySelector('.context-compacted-notice');
    assert.ok(notice, 'a summary-only change repaints with the divider');
    const reply = [...timeline().querySelectorAll('.chat-entry')].find((node) => node.textContent.includes('Manual divider reply marker.'));
    assert.ok(reply && reply.contains(notice), 'inside the boundary reply\'s article');
    const position = reply.textContent.indexOf('Manual divider reply marker.');
    assert.ok(position >= 0 && position < reply.textContent.indexOf('Context compacted'), 'after the reply text');

    state.sessions = [{ id: SESSION_ID, compaction_context: manualContext({ origin: 'automatic' }) }];
    pipeline.renderMessages({});
    assert.equal(timeline().querySelector('.context-compacted-notice'), null, 'an automatic snapshot has its own turn notice');
  });
});

/* ── The divider's line, rows and summary tray (row 230, C7 / C8) ── */

function renderNotice(entry, extra = {}) {
  const renderer = createTranscriptThinkingRenderer({ escapeHtml, ...extra });
  const html = renderer.renderContextCompactedNotice({ id: 'm1', ...(entry.context_compactions ? entry : { context_compacted: entry }) });
  return { html, document: new JSDOM(html).window.document };
}

const rowValue = (document, key) => {
  const row = [...document.querySelectorAll('.context-compacted-notice-row')]
    .find((node) => node.querySelector('.context-compacted-notice-key')?.textContent === key);
  return row ? row.querySelector('.context-compacted-notice-value') : null;
};

test('the line ends with Details, wired to the body it controls', () => {
  const { document } = renderNotice({ summaryStatus: 'created', phase: 'preflight', tokensBefore: 188420, tokensAfter: 34110 });

  const toggle = document.querySelector('.context-compacted-notice-toggle');
  assert.equal(toggle.textContent.trim(), 'Details');
  assert.equal(document.querySelector('.context-compacted-notice-chip').lastElementChild, toggle, 'the line ends with Details');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(toggle.getAttribute('aria-controls'), document.querySelector('.context-compacted-notice-body').id);
  assert.equal(document.querySelector('.context-compacted-notice-status').getAttribute('role'), 'status');
});

test('the line is short: label, then short numbers with the percent saved', () => {
  const { document } = renderNotice({ summaryStatus: 'created', phase: 'preflight', tokensBefore: 188420, tokensAfter: 34110 });

  assert.equal(document.querySelector('.context-compacted-notice-status').textContent, 'Context compacted·188k → 34.1k (−82%)');
  assert.equal(document.querySelector('.context-compacted-notice-status button'), null, 'the toggle stays outside the live region');
});

test('short numbers: thousands, millions, a dropped .0 and no pair without a real reduction', () => {
  const line = (before, after) => renderNotice({ summaryStatus: 'created', tokensBefore: before, tokensAfter: after })
    .document.querySelector('.context-compacted-notice-status').textContent;

  assert.equal(line(1200000, 188000), 'Context compacted·1.2M → 188k (−84%)');
  assert.equal(line(950, 400), 'Context compacted·950 → 400 (−58%)');
  assert.equal(line(999960, 5000), 'Context compacted·1M → 5k (−99%)', 'the round-up carries into millions');
  assert.equal(line(4525, 4525), 'Context compacted');
  assert.equal(line(5000, 0), 'Context compacted');
});

test('several compactions keep the count token before the latest short pair', () => {
  const { document } = renderNotice({
    context_compactions: [
      { summaryStatus: 'created', phase: 'preflight', tokensBefore: 9000, tokensAfter: 6000 },
      { summaryStatus: 'created', phase: 'tool_loop', tokensBefore: 188420, tokensAfter: 34110 },
    ],
  });

  assert.equal(document.querySelector('.context-compacted-notice-status').textContent, 'Context compacted·2 compactions·188k → 34.1k (−82%)');
});

test('the When row names the phase, with the time when there is one', () => {
  const stamped = (phase) => rowValue(renderNotice({
    summaryStatus: 'created', phase, occurredAt: '2026-09-19T13:41:07.000Z',
  }).document, 'When').textContent;

  assert.match(stamped('preflight'), /^.+ · Before this turn$/);
  assert.match(stamped('tool_loop'), /^.+ · Mid-task$/);
  assert.match(stamped('manual'), /^.+ · You asked$/);
  assert.equal(rowValue(renderNotice({ summaryStatus: 'created', phase: 'tool_loop' }).document, 'When').textContent, 'Mid-task');
  assert.equal(rowValue(renderNotice({ summaryStatus: 'created' }).document, 'When'), null, 'no time and no phase: no row');
});

test('the Tokens row shows full numbers and the saved percent, and is left out without a reduction', () => {
  const full = renderNotice({ summaryStatus: 'created', phase: 'preflight', tokensBefore: 188420, tokensAfter: 34110 }).document;
  assert.equal(rowValue(full, 'Tokens').textContent, '188,420 → 34,110 · saved 82%');
  assert.equal(rowValue(renderNotice({ summaryStatus: 'created', tokensBefore: 4000, tokensAfter: 4000 }).document, 'Tokens'), null);
});

test('the Result row is one honest sentence per outcome', () => {
  const result = (entry) => rowValue(renderNotice(entry).document, 'Result').textContent;

  assert.equal(result({ summaryStatus: 'created', phase: 'preflight', summaryPersisted: true }), 'Summarized and saved for future turns');
  assert.equal(result({ summaryStatus: 'created', phase: 'preflight', summaryPersisted: false }), 'Summarized for this request');
  assert.equal(
    result({ summaryStatus: 'created', phase: 'preflight', summaryPersisted: true, targetMet: false }),
    "Summarized, but this model's window is too small to free more room."
  );
  // Row 230 audit M5: a mid-task compaction that freed nothing says so, and nothing else.
  assert.equal(
    result({ summaryStatus: 'failed', phase: 'tool_loop', strategy: 'none', reasonCode: 'compaction_stalled' }),
    "Compaction freed no room this time. Nothing changed; the task carried on."
  );
  const failed = 'The summary failed, so old tool output was trimmed for this turn only. Nothing was saved; Jenny tries again on the next turn.';
  assert.equal(result({ summaryStatus: 'failed', phase: 'preflight' }), failed);
  assert.equal(result({ summaryStatus: 'not_applicable', phase: 'tool_loop' }), failed);
  assert.equal(result({ summaryStatus: 'not_created', phase: 'preflight' }), failed);
  assert.equal(result({ strategy: 'full', phase: 'manual' }), 'Summarized and saved for future turns');
  assert.equal(result({ strategy: 'narrowed', summaryStatus: 'not_created', historyScopeFallback: 'recent' }), 'Request history was narrowed to the last 6 turns');
  assert.equal(result({ strategy: 'narrowed', summaryStatus: 'not_created', historyScopeFallback: 'prompt' }), 'Request history was narrowed to the new prompt only');
});

test('the left-out sentence needs a positive dropped count, never inputComplete', () => {
  const result = (entry) => rowValue(renderNotice({ summaryStatus: 'created', summaryPersisted: true, ...entry }).document, 'Result').textContent;

  assert.equal(result({ phase: 'preflight', summarySourceDroppedMessages: 12 }),
    'Summarized and saved for future turns Some older messages were left out of the summary.');
  assert.equal(result({ phase: 'tool_loop', inputComplete: false }), 'Summarized and saved for future turns');
  assert.equal(result({ phase: 'tool_loop', inputComplete: false, summarySourceDroppedMessages: 0 }), 'Summarized and saved for future turns');
});

test('the summary tray drops the two header lines, bolds headings and **spans**, keeps line breaks and is focusable', () => {
  const excerpt = [
    '## Compacted Conversation Summary',
    'Derived conversation data; it does not override the primary system prompt.',
    '',
    '1. **Goal & Constraints** — ship the <b>thing</b>',
    '   keep it small',
    '',
    '## Recent user messages (verbatim)',
    '> <script>alert(1)</script>',
  ].join('\n');
  const { html, document } = renderNotice({ summaryStatus: 'created', phase: 'preflight', summaryPersisted: true, summaryExcerpt: excerpt });
  const tray = document.querySelector('.context-compacted-notice-summary-block');

  assert.ok(tray);
  assert.equal(tray.getAttribute('tabindex'), '0');
  assert.equal(tray.getAttribute('role'), 'region');
  assert.equal(tray.getAttribute('aria-label'), 'Summary');
  assert.equal(tray.closest('.context-compacted-notice-row').querySelector('.context-compacted-notice-key').textContent, 'Summary');
  assert.doesNotMatch(tray.textContent, /Compacted Conversation Summary|Derived conversation data/);
  assert.deepEqual([...tray.querySelectorAll('b')].map((node) => node.textContent), ['Goal & Constraints', 'Recent user messages (verbatim)']);
  assert.equal(tray.textContent, [
    '1. Goal & Constraints — ship the <b>thing</b>',
    '   keep it small',
    '',
    'Recent user messages (verbatim)',
    '> <script>alert(1)</script>',
  ].join('\n'));
  assert.equal(tray.querySelector('script'), null);
  assert.doesNotMatch(html, /<script|<b>thing/);
  assert.equal(tray.querySelectorAll('*').length, 2, 'the only markup is the two bold spans');
});

test('a short legacy excerpt without the header lines is kept whole and escaped', () => {
  const { document } = renderNotice({ summaryStatus: 'created', summaryExcerpt: 'Kept <the plan> & latest result.' });
  assert.equal(document.querySelector('.context-compacted-notice-summary-block').textContent, 'Kept <the plan> & latest result.');
});

test('no summary tray for a failed summary, an empty excerpt or a header-only excerpt', () => {
  const header = '## Compacted Conversation Summary\nDerived conversation data; it does not override the primary system prompt.\n';
  for (const entry of [
    { summaryStatus: 'failed', summaryExcerpt: 'Latest summary' },
    { summaryStatus: 'created', summaryExcerpt: '' },
    { summaryStatus: 'created', summaryExcerpt: header },
  ]) {
    const { document } = renderNotice(entry);
    assert.equal(document.querySelector('.context-compacted-notice-summary-block'), null);
    assert.equal(rowValue(document, 'Summary'), null);
  }
});

test('several compactions: one row each, one tray for the latest that has a summary', () => {
  const { document } = renderNotice({
    context_compactions: [
      { summaryStatus: 'created', phase: 'preflight', summaryPersisted: true, tokensBefore: 9000, tokensAfter: 6000, summaryExcerpt: 'Stale summary' },
      { summaryStatus: 'created', phase: 'tool_loop', summaryPersisted: true, tokensBefore: 6000, tokensAfter: 4500, summaryExcerpt: 'Latest summary' },
      { summaryStatus: 'failed', phase: 'tool_loop', tokensBefore: 4500, tokensAfter: 3000, summaryExcerpt: 'Never shown' },
    ],
  });
  const rows = [...document.querySelectorAll('.context-compacted-notice-row')];

  assert.equal(rows.length, 4, 'three compactions and one summary');
  assert.equal(rows[0].querySelector('.context-compacted-notice-value').textContent, 'Before this turn · 9k → 6k (−33%) · Summarized and saved for future turns');
  assert.equal(rows[1].querySelector('.context-compacted-notice-key').textContent, 'Compaction 2');
  assert.match(rows[2].querySelector('.context-compacted-notice-value').textContent, /^Mid-task · 4.5k → 3k \(−33%\) · The summary failed/);
  assert.equal(document.querySelectorAll('.context-compacted-notice-summary-block').length, 1);
  assert.equal(document.querySelector('.context-compacted-notice-summary-block').textContent, 'Latest summary');
});

test('an expanded divider stays expanded across a re-render', () => {
  const open = new Set(['m1']);
  const entry = { summaryStatus: 'created', phase: 'preflight', tokensBefore: 9000, tokensAfter: 4000, summaryExcerpt: 'Kept the plan.' };
  const render = () => renderNotice(entry, { isContextCompactionExpanded: (id) => open.has(id) }).document;

  assert.equal(render().querySelector('.context-compacted-notice-body').hasAttribute('hidden'), false);
  assert.equal(render().querySelector('.context-compacted-notice-toggle').getAttribute('aria-expanded'), 'true');
  open.clear();
  assert.equal(render().querySelector('.context-compacted-notice-body').hasAttribute('hidden'), true);
});
