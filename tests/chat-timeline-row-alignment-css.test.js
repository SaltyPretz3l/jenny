'use strict';

// Timeline row alignment pass (2026-10-20): each pin below names a measured
// misalignment the rule fixes, so a later edit that undoes one fails here.
const test = require('node:test');
const assert = require('node:assert/strict');

const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

test('the commentary kicker takes no flex-gap slot in its row', () => {
  // An inline span is still a flex item in the .chat-row column and took a
  // row-gap slot, dropping commentary text 8px below other rows.
  assertDeclares(loadCascade(), '.chat-commentary-kicker', { display: 'contents' }, { sheet: 'styles/chat-commentary-v2.css' });
});

test('narrow chat does not indent the first child wrapper off the root rail', () => {
  assertDeclares(loadCascade(), '.chat-view .chat-thread-children[data-thread-depth="1"]', { 'padding-inline-start': '0' },
    { sheet: 'styles/chat-media-queries.css', at: '(max-width: 700px)' });
});

test('rows carry no gutter dot or rail line: the per-kind dot axis and the root rail are gone', () => {
  const css = loadCascade();
  const rail = css.rules.filter((rule) => rule.sheet === 'styles/chat-thread-rail.css');
  assert.ok(rail.length > 0, 'the thread rail sheet has rules');
  const mentions = (pattern) => rail.filter((rule) => pattern.test(rule.selector)
    || rule.declarations.some(([prop, value]) => pattern.test(`${prop}: ${value}`))).map((rule) => rule.selector);
  assert.deepEqual(mentions(/--row-dot-center/), []);
  assert.deepEqual(mentions(/\.chat-row-node-dot/), []);
  assert.deepEqual(mentions(/\.chat-thread-root::before/), []);
  // The retired tool_step approval side bar never matched a rendered row.
  assert.deepEqual(mentions(/data-row-kind="tool_step"/), []);
});

test('approval cards hang their dot and mark on the tool row dot axis', () => {
  const css = loadCascade();
  const tools = { sheet: 'styles/chat-tools.css' };
  assertDeclares(css, '.approval-gap-row', { '--approval-text-inset': 'calc(2 * var(--space-3) + var(--tl-dot-size))' }, tools);
  assertDeclares(css, '.approval-gap-row .tool-approval-block', { 'padding-inline-start': 'var(--approval-text-inset)' }, tools);
  assertDeclares(css, '.approval-gap-row .tool-approval-kicker', { 'margin-inline-start': 'calc(-1 * (var(--tl-dot-size) + var(--space-3)))' }, tools);
  assertDeclares(css, '.approval-gap-row > .tool-approval-receipt--resolved > .tool-approval-receipt-mark', { 'flex-basis': 'var(--approval-text-inset)' },
    { sheet: 'styles/chat-tool-markers.css' });
});

test('narrow tool rows keep the name ahead of the path chip', () => {
  const css = loadCascade();
  const machinery = { sheet: 'styles/chat-machinery.css' };
  assertDeclares(css, '.tool-call-row--minimal .tool-call-name', { 'max-width': 'max(40%, 6em)' }, machinery);
  assertDeclares(css, '.tool-call-row--minimal .tool-call-main', { overflow: 'hidden' }, machinery);
});

test('machinery lines that are never ledger members keep the row pitch and left-align job receipts', () => {
  // 2026-12-14: the live "Thinking" line and a "Background job ... finished" receipt took the 16px prose break
  // after a folded step, and the receipt sat 6px short of a row.
  // 2026-12-15: .chat-row is flex-direction: column, so align-items: center without flex-direction: row
  // horizontally centered the background-job receipt text.
  const css = loadCascade();
  const rail = { sheet: 'styles/chat-thread-rail.css' };
  assertDeclares(css, '.turn-row-list .chat-row[data-ledger-member]:not([data-ledger-show="true"]) + .chat-row:not([data-ledger-member]):not([data-row-kind="now_line"]):not(:has(.chat-job-receipt))',
    { 'margin-block-start': 'var(--tl-cluster-gap)' }, rail);
  assertDeclares(css, '.turn-row-list .chat-row[data-row-kind="system_notice"]:has(.chat-job-receipt)',
    { 'flex-direction': 'row', 'align-items': 'center', 'min-block-size': 'var(--tl-row-h)', 'padding-block': '0' }, rail);
});

test('timeline machinery rows carry breathing room and collapse grid-only test records until opened', () => {
  const css = loadCascade();
  const tokens = { sheet: 'styles/chat-timeline-tokens.css' };
  assertDeclares(css, ':root', { '--tl-row-gap': 'var(--space-3)' }, tokens);
  assertDeclares(css, '#ideChatDock', { '--tl-row-gap': 'var(--space-2)' }, tokens);
  assertDeclares(css, '.tool-test-progress[data-grid-only="true"][data-grid-open="false"]',
    { display: 'none' }, { sheet: 'styles/chat-test-progress.css' });
  assertDeclares(css, '.tool-call-status-cluster .tool-call-row-link',
    { 'font-size': 'var(--tl-font-meta)', 'white-space': 'nowrap' }, { sheet: 'styles/chat-test-progress.css' });
});

test('a thought row draws no status dot in the Thinking view, whatever its state', () => {
  // 2026-12-14: only finished thoughts dropped the dot, so a streaming or failed
  // thought still drew one and its words sat a dot-width off the row edge.
  assertDeclares(loadCascade(), '.chat-timeline[data-transcript-view="thinking"] .reasoning-row-header > .status-dot',
    { display: 'none' }, { sheet: 'styles/chat-machinery.css' });
});

test('the live activity row under a message starts on the message edge', () => {
  // 2026-12-14: "Preparing the plan" kept its hidden dot's room (visibility) and its
  // own start padding, so its words sat ~19px in from the message text.
  const css = loadCascade();
  const sheet = { sheet: 'styles/chat-activity-row.css' };
  assertDeclares(css, '.chat-timeline[data-transcript-view="thinking"] .turn-activity-row:not(.now-line)',
    { 'margin-inline-start': 'calc(-1 * var(--space-3))' }, sheet);
  assertDeclares(css, '.chat-sprite-layer.visible ~ .chat-timeline[data-transcript-view="thinking"] .turn-activity-row > .status-dot',
    { display: 'none' }, sheet);
  assertDeclares(css, '.chat-sprite-layer.visible ~ .chat-timeline[data-transcript-view="thinking"] .turn-activity-row > .turn-activity-glyph',
    { display: 'none' }, sheet);
});

test('a test command record starts on its row words in the Thinking view', () => {
  // 2026-12-14: the record's 18px inset counts the toggle padding and a status dot, but the
  // Thinking view pulls the padding back and a settled step draws no dot, so the failed
  // files sat 18px right of "Bash" and every other row's words.
  const css = loadCascade();
  const sheet = { sheet: 'styles/chat-thinking-steps.css' };
  const row = '.chat-timeline[data-transcript-view="thinking"] .turn-row-list .tool-call-row--minimal > .tool-test-progress';
  assertDeclares(css, row, { 'padding-inline-start': '0' }, sheet);
  assertDeclares(css, `${row}[data-test-progress-state="live"]`,
    { 'padding-inline-start': 'calc(var(--tl-dot-size) + var(--space-3))' }, sheet);
});

test('chat timeline rows align flush with composer edges across personal, IDE dock, and Team timelines', () => {
  const css = loadCascade();
  assertDeclares(css, '.chat-thread-node-row', { 'grid-template-columns': 'minmax(0, 1fr)' }, { sheet: 'styles/chat-thread-rail.css' });
  assertDeclares(css, '.chat-thread-node-article', { 'grid-column': '1' }, { sheet: 'styles/chat-thread-rail.css' });
  assertDeclares(css, '.ide-chat-dock-body', { '--content-column-width': 'calc(100cqi - 32px)', '--composer-width': 'calc(100% - 32px)' }, { sheet: 'styles/ide-chat-dock.css' });
  assertDeclares(css, '.ide-chat-dock-body #composerWrap', { padding: '0 0 var(--space-4)' }, { sheet: 'styles/ide-chat-dock.css' });
  assertDeclares(css, '.ide-chat-dock-body .chat-thread-scroll', { 'scrollbar-gutter': 'stable both-edges' }, { sheet: 'styles/ide-chat-dock.css' });
  assertDeclares(css, '.team-scroll', { 'scrollbar-gutter': 'stable both-edges' }, { sheet: 'styles/team-chat-timeline.css' });
  assertDeclares(css, '.team-conv--channel .team-conv__scroll', { 'scrollbar-gutter': 'stable both-edges' }, { sheet: 'styles/team-projects-conversation.css' });
  assertDeclares(css, '.chat-thread-column', { '--_dot-offset': 'max(8px, var(--chat-sprite-rail-offset) / 2)' }, { sheet: 'styles/chat-thread.css' });
});

test('primary Build it button and accent-filled badges keep --widget-button-primary-color across palettes', () => {
  const css = loadCascade();
  assert.deepEqual(css.rulesFor('.plan-document-receipt__build', { sheet: 'styles/chat-plan-document.css' }), [],
    'unscoped .plan-document-receipt__build must not override .btn--primary text color');
  assertDeclares(css, '.plan-document-receipt__build.btn--ghost', { color: 'var(--text-link)' }, { sheet: 'styles/chat-plan-document.css' });
  assertDeclares(css, '.ide-presentation-chip-show:hover', { color: 'var(--widget-button-primary-color)' }, { sheet: 'styles/ide-presentation.css' });
  assertDeclares(css, '.team-count[data-mention="true"]', { color: 'var(--widget-button-primary-color)' }, { sheet: 'styles/team-chat-shell.css' });
  assertDeclares(css, '.ide-tree-drag-ghost-count', { color: 'var(--widget-button-primary-color)' }, { sheet: 'styles/ide-explorer.css' });
});

test('no rule makes one new row restyle every row of a long turn (row 268)', () => {
  // Measured on 1,978 rows: each rule below made an insert before the last row recompute the whole list (40 to 90 ms).
  const parts = loadCascade().rules.flatMap((rule) => rule.selectors.map((selector) => ({ selector, sheet: rule.sheet })));
  assert.ok(parts.length > 3000, 'the whole cascade is read');
  // A step that names no class, id or attribute outside :not(): `*`, `summary`. As the left side of + or ~ it fits
  // any new row, and Chromium then restyles whatever the right side does not name.
  const bare = (step) => !/[.#[]/.test(step.replace(/:not\([^()]*(\([^()]*\))?[^()]*\)/g, '')) || /:is\([^)]*(^|[ ,(])[a-z*][\w-]*\s*[,)]/.test(step);
  const bareSibling = parts.filter(({ selector }) => {
    const steps = selector.replace(/\s*([>+~])\s*(?![^[]*\])/g, ' $1 ').split(/ (?![^()]*\))/);
    return steps.some((step, index) => /^[+~]$/.test(step) && bare(steps[index - 1]) && !/^[a-z]/.test(steps[index + 1]) && bare(steps[index + 1]));
  });
  assert.deepEqual(bareSibling, []);
  const fromHeading = parts.filter(({ selector }) => /:has\(~ \[data-row-kind="work_ledger"\]|data-ledger-expanded[^ ]* ~/.test(selector));
  assert.deepEqual(fromHeading, [], 'a row carries data-ledger-lead or data-ledger-edge instead of looking for the heading');
});

test('a narrow tool row wraps its facts onto a second line instead of cutting them', () => {
  const css = loadCascade();
  const block = { sheet: 'styles/chat-tool-block-v2.css' };
  assertDeclares(css, '.tool-call-row--minimal .tool-call-status-cluster', { flex: '0 1 auto', 'flex-wrap': 'wrap', 'min-width': '0' }, block);
  assertDeclares(css, '.tool-call-row--minimal .tool-call-meta', { 'white-space': 'normal' }, block);
});

test('the reply ends above the jump pill while the pill shows', () => {
  assertDeclares(loadCascade(), '.chat-thread-stage:has(> .chat-jump-latest[data-visible="true"]) .chat-thread-scroll',
    { 'mask-image': 'linear-gradient(to top, transparent 44px, #000 60px)' }, { sheet: 'styles/chat-timeline-orientation-v2.css' });
});
