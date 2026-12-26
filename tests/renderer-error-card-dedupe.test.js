/**
 * tests/renderer-error-card-dedupe.test.js
 *
 * Coverage for the already-implemented same-turn error-card dedupe +
 * button-cap/demotion + recoveryClass mapping additions:
 *   - renderer/chat/renderer-turn-row-error-dedupe-utils.js (NEW)
 *   - renderer/chat/renderer-turn-row-render-utils.js (buildErrorCodeNoticeMarkup
 *     now consults the dedupe and threads suppressedErrors into the card)
 *   - renderer/chat/renderer-error-recovery-utils.js (BACKEND_CLASS_TO_LOCAL_CLASS
 *     mapping; danger-card 2-button cap with demotion into Details; suppressedErrors
 *     rendered as "Also: CODE — message" lines)
 *
 * Uses the createTurnRowRenderUtils harness pattern established in
 * tests/renderer-turn-row-error-dedupe-utils.test.js and
 * tests/renderer-turn-row-render-utils.test.js (read both before writing this file):
 * buildTurnRowListMarkup is the integration entry point that exercises
 * buildSystemNoticeRowMarkup -> resolveTurnErrorDedupe -> buildErrorCodeNoticeMarkup
 * end to end, using the REAL renderer-error-recovery-utils module (not a stub)
 * so the button-cap/demotion and suppressedErrors "Also:" rendering are exercised
 * through the actual card markup.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { createTurnRowRenderUtils } = require('../renderer/chat/renderer-turn-row-render-utils');
const errorRecoveryUtils = require('../renderer/chat/renderer-error-recovery-utils');

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Real error-recovery module wired in (not a stub) so dedupe + button-cap +
// suppressedErrors folding are exercised through the actual card markup.
function createRenderer(overrides = {}) {
  return createTurnRowRenderUtils({
    MESSAGE_STATUS: { STREAMING: 'streaming' },
    escapeHtml,
    renderMarkdown(text) {
      return `<p>${escapeHtml(text)}</p>`;
    },
    renderStreamingMarkdownUnits(text) {
      return { html: `<p>${escapeHtml(text)}</p>`, units: [], changedStartIndex: -1 };
    },
    renderAssistantFailureNotice(message) {
      return errorRecoveryUtils.renderTimelineErrorCard(message);
    },
    ...overrides,
  });
}

/* ── Same-turn dedupe via the full render pipeline ── */

test('two assistant_error rows on one turn: exactly one .chat-error-card renders, non-terminal suppressed, terminal absorbs "Also:"', () => {
  const renderer = createRenderer();
  const midTurnRow = {
    row_id: 'row:mid',
    turn_id: 'turn_dup',
    kind: 'system_notice',
    primary_message_id: 'assistant_error_mid',
    payload: {
      subkind: 'assistant_error',
      event_seq: 1,
      error_code: 'CMP-TOOL-0002',
      message: 'Tool-ish mid-turn notice',
    },
  };
  const terminalRow = {
    row_id: 'row:terminal',
    turn_id: 'turn_dup',
    kind: 'system_notice',
    primary_message_id: 'assistant_error_terminal',
    payload: {
      subkind: 'assistant_error',
      event_seq: 2,
      stream_error: 'Stream failed hard',
      error_code: 'CMP-SIDECAR-0003',
    },
  };

  const rows = [midTurnRow, terminalRow];
  const html = renderer.buildTurnRowListMarkup(rows, []);

  const cardMatches = html.match(/chat-error-card--danger/g) || [];
  assert.equal(cardMatches.length, 1, 'exactly one .chat-error-card renders for the turn');
  assert.match(html, /Also: CMP-TOOL-0002.*Tool-ish mid-turn notice/, 'terminal card details fold the suppressed sibling');

  // Direct unit check that buildRowBodyMarkup returns '' for the suppressed (non-terminal) row.
  const midTurnAlone = renderer.buildRowBodyMarkup(midTurnRow, [], { siblingRows: rows });
  assert.equal(midTurnAlone, '', 'the non-terminal row returns empty (suppressed) when rendered standalone with siblingRows');
});

test('terminal-pick fallback: no stream_error on either row, last row in order wins', () => {
  const renderer = createRenderer();
  const rowA = {
    row_id: 'row:a',
    turn_id: 'turn_fallback',
    kind: 'system_notice',
    primary_message_id: 'assistant_error_a',
    payload: { subkind: 'assistant_error', event_seq: 1, error_code: 'CMP-TOOL-0001', message: 'first' },
  };
  const rowB = {
    row_id: 'row:b',
    turn_id: 'turn_fallback',
    kind: 'system_notice',
    primary_message_id: 'assistant_error_b',
    payload: { subkind: 'assistant_error', event_seq: 2, error_code: 'CMP-TOOL-0002', message: 'second (last in order)' },
  };
  const rows = [rowA, rowB];

  const htmlA = renderer.buildRowBodyMarkup(rowA, [], { siblingRows: rows });
  const htmlB = renderer.buildRowBodyMarkup(rowB, [], { siblingRows: rows });

  assert.equal(htmlA, '', 'first row (not last, no stream_error anywhere) is suppressed');
  assert.notEqual(htmlB, '', 'last row in stable order renders the surviving card');
  assert.match(htmlB, /chat-error-card--danger/);
  assert.match(htmlB, /CMP-TOOL-0002/);
});

test('rows from different turn_ids never suppress each other', () => {
  const renderer = createRenderer();
  const rowTurn1 = {
    row_id: 'row:t1',
    turn_id: 'turn_1',
    kind: 'system_notice',
    primary_message_id: 'assistant_error_t1',
    payload: { subkind: 'assistant_error', event_seq: 1, stream_error: 'Turn 1 failed', error_code: 'CMP-AI-0002' },
  };
  const rowTurn2 = {
    row_id: 'row:t2',
    turn_id: 'turn_2',
    kind: 'system_notice',
    primary_message_id: 'assistant_error_t2',
    payload: { subkind: 'assistant_error', event_seq: 1, stream_error: 'Turn 2 failed', error_code: 'CMP-AI-0005' },
  };
  const rows = [rowTurn1, rowTurn2];
  const html = renderer.buildTurnRowListMarkup(rows, []);

  const cardMatches = html.match(/chat-error-card--danger/g) || [];
  assert.equal(cardMatches.length, 2, 'both turns render their own card — no cross-turn suppression');
  assert.match(html, /Turn 1 failed/);
  assert.match(html, /Turn 2 failed/);
});

/* ── Danger card button cap / demotion ── */

test('danger card that previously produced 3+ buttons caps top-level actions at 2, demotes the rest into Details, and never disables a button', () => {
  const html = errorRecoveryUtils.renderTimelineErrorCard({
    id: 'msg_setup_1',
    session_id: 'sess_1',
    stream_error: 'A tools workspace root is not configured.',
    error_code: 'CMP-CFG-0001',
    recovery_class: 'setup',
    next_action: 'open_settings',
    recovery_actions: [
      { id: 'open_settings', label: 'Open settings' },
      { id: 'open_diagnostics', label: 'Open diagnostics' },
    ],
  });

  // Top-level action row: exactly the primary + "View in logs" = 2 buttons.
  const actionsRowMatch = html.match(/<div class="chat-error-card-actions">([\s\S]*?)<\/div>\s*<\/div>\s*$/);
  assert.ok(actionsRowMatch, 'top-level actions row present');
  const topLevelButtonCount = (actionsRowMatch[1].match(/<button/g) || []).length;
  assert.equal(topLevelButtonCount, 2, 'top-level action row has at most 2 buttons (primary + View in logs)');
  assert.match(html, /data-inv-error-action="open_settings"[^]*?class="inv-error-action inv-error-action--primary"|class="inv-error-action inv-error-action--primary"[^]*?data-inv-error-action="open_settings"/);
  assert.match(html, /data-inv-error-action="open_logs"/, 'View in logs present as the second top-level action');

  // Demoted action (open_diagnostics) appears inside Details with the demoted class.
  const detailsMatch = html.match(/<details class="chat-error-card-details inv-disclosure">([\s\S]*)<\/details>/);
  assert.ok(detailsMatch, 'details disclosure present');
  assert.match(detailsMatch[1], /chat-error-card-details-actions/, 'demoted actions wrapper present');
  assert.match(detailsMatch[1], /data-inv-error-action="open_diagnostics"/, 'open_diagnostics demoted into details');
  assert.match(detailsMatch[1], /class="inv-error-action chat-error-card-details-action/, 'demoted action carries chat-error-card-details-action class');
  assert.ok(!html.includes('data-inv-error-action="open_diagnostics"' ) || detailsMatch[1].includes('data-inv-error-action="open_diagnostics"'), 'open_diagnostics only appears inside details');
  assert.ok(!actionsRowMatch[1].includes('open_diagnostics'), 'demoted action does not also appear at top level');

  // No button anywhere is disabled.
  assert.ok(!/\bdisabled\b/.test(html), 'no disabled attribute anywhere in the card');
  assert.ok(!/aria-disabled="true"/.test(html), 'no aria-disabled="true" anywhere in the card');
});

test('calm cards are not subject to the 2-button cap (only danger cards demote)', () => {
  const html = errorRecoveryUtils.renderTimelineErrorCard({
    id: 'msg_calm_1',
    stream_error: 'Turn cancelled',
    recovery_class: 'cancelled',
    recovery_actions: [
      { id: 'retry_turn', label: 'Retry turn' },
      { id: 'restart_sidecar', label: 'Restart sidecar' },
    ],
  });
  assert.ok(!html.includes('chat-error-card-details-action'), 'calm card has no demoted-details wrapper');
  assert.ok(!/\bdisabled\b/.test(html), 'no disabled attribute on calm card');
});

/* ── recoveryClass -> local ErrorClass mapping ── */

test('recovery_class "runtime" + a CMP-LOOP-* code maps to the loop class (retry synthesized, no settings/tool actions)', () => {
  const html = errorRecoveryUtils.renderTimelineErrorCard({
    id: 'msg_loop_1',
    stream_error: 'Processing loop detected',
    error_code: 'CMP-LOOP-0001',
    recovery_class: 'runtime',
  });
  assert.match(html, /data-error-class="loop"/, 'runtime backend class derives the local loop class');
  assert.match(html, /data-inv-error-action="retry"/, 'loop class is retryable — synthesized retry present');
  assert.ok(!html.includes('data-inv-error-action="settings"'), 'no settings action for a loop-classified error');
});

test('an unknown backend recovery_class falls back to classifyError(errorCode)', () => {
  const html = errorRecoveryUtils.renderTimelineErrorCard({
    id: 'msg_fallback_1',
    stream_error: 'Tool execution failed',
    error_code: 'CMP-TOOL-0002',
    recovery_class: 'some_future_backend_class_not_in_the_map',
  });
  assert.match(html, /data-error-class="tool"/, 'unmapped backend class falls back to code-derived classifyError -> tool');
  assert.match(html, /Tool failed/, 'tool-class local title used as fallback');
});

/* ── Regression guard: single-error turn unchanged ── */

test('regression guard: a single-error turn still renders exactly one card, retry primary, View in logs second, no suppressedErrors leak', () => {
  const renderer = createRenderer();
  const rows = [{
    row_id: 'row:solo',
    turn_id: 'turn_solo',
    kind: 'system_notice',
    primary_message_id: 'assistant_error_solo',
    payload: {
      subkind: 'assistant_error',
      event_seq: 1,
      stream_error: 'Provider exploded',
      error_code: 'CMP-AI-0005',
    },
  }];
  const html = renderer.buildTurnRowListMarkup(rows, []);

  const cardMatches = html.match(/chat-error-card--danger/g) || [];
  assert.equal(cardMatches.length, 1, 'exactly one card renders');
  assert.ok(!html.includes('Also:'), 'no suppressed-error line leaks in for a solo error');

  const actionsRowMatch = html.match(/<div class="chat-error-card-actions">([\s\S]*?)<\/div>\s*<\/div>\s*$/);
  assert.ok(actionsRowMatch, 'actions row present');
  const actionIds = [...actionsRowMatch[1].matchAll(/data-inv-error-action="([a-z_-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(actionIds, ['retry', 'open_logs'], 'retry is primary (first), View in logs is second');
});

/* ── Out of credit (row 166 P2, C16): Open Console leads, CMP-CLOUD-1003 is unchanged ── */

function actionIdsOf(html) {
  const row = html.match(/<div class="chat-error-card-actions">([\s\S]*?)<\/div>\s*<\/div>\s*$/);
  assert.ok(row, 'actions row present');
  return [...row[1].matchAll(/data-inv-error-action="([a-z_-]+)"/g)].map((m) => m[1]);
}

const OUT_OF_CREDIT_MESSAGE = "Anthropic refused this message because the account's credit has run out. Nothing was sent to another model.";
const OUT_OF_CREDIT_HINT = "Add credit on the Console's billing page, then retry.";

test('CMP-CLOUD-1005 with backend recovery fields: Open Console leads and is primary, Retry sits in Details, copy is fixed', () => {
  const html = errorRecoveryUtils.renderTimelineErrorCard({
    id: 'msg_credit_1',
    session_id: 'sess_1',
    stream_error: 'provider request failed: billing_error',
    error_code: 'CMP-CLOUD-1005',
    retryable: false,
    recovery_class: 'credit_balance_low',
    recovery_title: 'Out of API credit',
    recovery_hint: OUT_OF_CREDIT_HINT,
    next_action: 'open_console',
    recovery_actions: [
      { id: 'open_console', label: 'Open Console' },
      { id: 'retry_turn', label: 'Retry' },
      { id: 'open_logs', label: 'View in logs' },
    ],
  });

  assert.deepEqual(actionIdsOf(html), ['open_console', 'open_logs'], 'Open Console first, View in logs once');
  assert.match(html, /class="inv-error-action inv-error-action--primary"[^>]*data-inv-error-action="open_console"|data-inv-error-action="open_console"[^>]*class="inv-error-action inv-error-action--primary"/);
  const details = html.match(/<details class="chat-error-card-details inv-disclosure">([\s\S]*)<\/details>/);
  assert.ok(details, 'details disclosure present');
  assert.match(details[1], /data-inv-error-action="retry_turn"/, 'Retry is kept, demoted into Details');
  assert.ok(!details[1].includes('data-inv-error-action="open_logs"'), 'View in logs is not duplicated in Details');
  assert.match(html, /chat-error-card-title">Out of API credit</);
  assert.ok(html.includes(escapeHtml(OUT_OF_CREDIT_MESSAGE)), 'the card says what happened');
  assert.ok(html.includes(escapeHtml(OUT_OF_CREDIT_HINT)));
  assert.ok(!html.includes('billing_error'), 'provider text is not echoed into the card');
  assert.match(html, /data-error-class="credit_balance_low"/);
});

test('CMP-CLOUD-1005 without backend recovery fields: the local fallback gives the same class, copy and Open Console first', () => {
  const html = errorRecoveryUtils.renderTimelineErrorCard({
    id: 'msg_credit_2',
    session_id: 'sess_1',
    stream_error: 'provider request failed: billing_error',
    error_code: 'CMP-CLOUD-1005',
  });

  assert.deepEqual(actionIdsOf(html), ['open_console', 'open_logs']);
  assert.match(html, /chat-error-card-title">Out of API credit</);
  assert.ok(html.includes(escapeHtml(OUT_OF_CREDIT_MESSAGE)));
  assert.ok(html.includes(escapeHtml(OUT_OF_CREDIT_HINT)));
  assert.match(html, /data-error-class="credit_balance_low"/);
  const details = html.match(/<details class="chat-error-card-details inv-disclosure">([\s\S]*)<\/details>/);
  assert.match(details[1], /data-inv-error-action="retry"/, 'a re-send stays available, after Open Console');
  assert.equal(errorRecoveryUtils.isRetryable('CMP-CLOUD-1005', 'provider request failed: billing_error'), false);
});

test('CMP-CLOUD-1003 is unchanged: connection class, Retry first, no Open Console', () => {
  const html = errorRecoveryUtils.renderTimelineErrorCard({
    id: 'msg_http_1',
    session_id: 'sess_1',
    stream_error: 'provider request failed with status 500',
    error_code: 'CMP-CLOUD-1003',
  });
  assert.deepEqual(actionIdsOf(html), ['retry', 'open_logs']);
  assert.match(html, /data-error-class="transport"/);
  assert.match(html, /chat-error-card-title">Connection issue</);
  assert.ok(!html.includes('open_console'));
  assert.ok(!html.includes('credit'));
});

test('the Open Console action opens the Console billing page through window.open, with no new IPC', async () => {
  const { createShellRecoveryActions } = require('../renderer/shell/renderer-shell-recovery-actions');
  const opened = [];
  const actions = createShellRecoveryActions({
    state: {},
    windowRef: { open: (...args) => { opened.push(args); } },
  });

  await actions.handleErrorRecoveryAction({ action: 'open_console' });

  assert.deepEqual(opened, [['https://console.anthropic.com/settings/billing', '_blank', 'noopener,noreferrer']]);
});

// F2 (harness session review): a plan_drift preempted turn offers Continue, never Retry.
const PREEMPTED_CARD = {
  id: 'msg_preempted_1',
  session_id: 'sess_1',
  stream_error: 'The approved step did not run.',
  recovery_class: 'approval_preempted',
  recovery_title: 'Approved step did not run',
  recovery_hint: 'The approved step did not run: the session changed while it waited for you. Work done before it is kept.',
  next_action: 'continue_turn',
  recovery_actions: [
    { id: 'continue_turn', kind: 'continue', label: 'Continue', priority: 10 },
    { id: 'open_diagnostics', kind: 'diagnostics', label: 'Open diagnostics', priority: 30 },
  ],
};

test('an approval_preempted card shows Continue and Open diagnostics, and no Retry', () => {
  const html = errorRecoveryUtils.renderTimelineErrorCard(PREEMPTED_CARD);
  assert.deepEqual(actionIdsOf(html), ['continue_turn', 'open_diagnostics']);
  assert.match(html, /chat-error-card-title">Approved step did not run</);
  assert.ok(!html.includes('retry_turn') && !html.includes('data-inv-error-action="retry"'));
  // Nothing failed: a calm card, with Continue as its leading button.
  assert.match(html, /data-error-severity="calm"/);
  assert.match(html, /inv-error-action--primary" data-inv-error-action="continue_turn"/);
});

// Row 270: an approval nobody answered is a calm card in plain words, with the raw status text left out.
test('an approval_expired card is calm, offers Retry and drops the raw status line', () => {
  const html = errorRecoveryUtils.renderTimelineErrorCard({
    id: 'msg_expired_1', session_id: 'sess_1', stream_error: 'Turn settled with terminal status timeout.', retryable: true,
    terminal_status: 'timeout', terminal_subcode: 'approval',
    recovery_class: 'approval_expired', recovery_title: 'Nobody answered in time',
    recovery_hint: 'Jenny waited for your answer, then stopped. Retry runs the request again.', next_action: 'retry_turn',
    recovery_actions: [
      { id: 'retry_turn', kind: 'retry', label: 'Retry turn', priority: 10 },
      { id: 'open_diagnostics', kind: 'diagnostics', label: 'Open diagnostics', priority: 30 },
    ],
  });
  assert.match(html, /data-error-severity="calm"/);
  assert.match(html, /chat-error-card-title">Nobody answered in time</);
  assert.match(html, /Jenny waited for your answer, then stopped/);
  assert.ok(!html.includes('Turn settled with terminal status'));
  assert.deepEqual(actionIdsOf(html), ['retry_turn', 'open_diagnostics']);
});

test('an approval_preempted card never falls back to Regenerate, even when marked retryable', () => {
  const html = errorRecoveryUtils.renderTimelineErrorCard({ ...PREEMPTED_CARD, retryable: true });
  assert.deepEqual(actionIdsOf(html), ['continue_turn', 'open_diagnostics']);
  assert.ok(!html.includes('data-inv-error-action="retry"'));
});

test('an older approval_preempted card hides Continue once a newer reply exists', () => {
  const html = errorRecoveryUtils.renderTimelineErrorCard({ ...PREEMPTED_CARD, superseded: true });
  assert.ok(!html.includes('continue_turn'), 'a settled card offers no Continue');
  assert.ok(html.includes('open_logs') || html.includes('open_diagnostics'), 'navigation stays');
});

function createRecoveryActionsHarness({ windowRef = {}, state = {} } = {}) {
  const { createShellRecoveryActions } = require('../renderer/shell/renderer-shell-recovery-actions');
  const errors = [];
  const actions = createShellRecoveryActions({
    state,
    windowRef,
    showComposerActionError: (error, title) => { errors.push({ message: error.message, title }); },
  });
  return { actions, errors };
}

test('continue_turn sends the continue text to the card session through rendererSendChatPrompt', async () => {
  const sent = [];
  const { actions, errors } = createRecoveryActionsHarness({
    windowRef: { rendererSendChatPrompt: (...args) => { sent.push(args); } },
    state: { currentSessionId: 'sess_current' },
  });

  await actions.handleErrorRecoveryAction({ action: 'continue_turn', sessionId: 'sess_card' });
  await actions.handleErrorRecoveryAction({ action: 'continue_turn' });

  assert.deepEqual(sent, [
    ['Please continue from where you stopped.', 'sess_card'],
    ['Please continue from where you stopped.', 'sess_current'],
  ]);
  assert.deepEqual(errors, []);
});

test('continue_turn reports Continue Unavailable when the send function or the session is missing', async () => {
  const sent = [];
  const noSend = createRecoveryActionsHarness({ state: { currentSessionId: 'sess_current' } });
  await noSend.actions.handleErrorRecoveryAction({ action: 'continue_turn' });
  assert.equal(noSend.errors.length, 1);
  assert.equal(noSend.errors[0].title, 'Continue Unavailable');

  const noSession = createRecoveryActionsHarness({
    windowRef: { rendererSendChatPrompt: (...args) => { sent.push(args); } },
  });
  await noSession.actions.handleErrorRecoveryAction({ action: 'continue_turn' });
  assert.equal(noSession.errors.length, 1);
  assert.equal(noSession.errors[0].title, 'Continue Unavailable');
  assert.deepEqual(sent, []);
});
