const test = require('node:test');
const assert = require('node:assert/strict');
const { buildAssistantMetaLabel, buildShortAssistantMetaLabel, normalizeChatMessages } = require('../renderer/chat/chat-message-utils');
const model = require('../renderer/chat/renderer-context-usage-model');
const { normalizeMessageFields } = require('../services/backend/message-normalization');
const format = value => value;
const { JSDOM } = require('jsdom');
const { createTranscriptActionRenderer } = require('../renderer/chat/renderer-transcript-actions');
const { buildMessageActionModel } = require('../renderer/chat/chat-bubble-action-utils');
const { escapeHtml } = require('../shared/string-utils');
const { buildTurnEventFromStreamPayload } = require('../renderer/chat/renderer-turn-reducer');
const { projectTurnTree } = require('../shared/renderer-turn-tree-projector');
const { assertDeclares, loadCascade } = require('./helpers/css-cascade');

test('long metadata is focusable, fully exposed, escaped, and retains action targets', () => {
  const renderer = createTranscriptActionRenderer({ buildMessageActionModel, escapeHtml });
  const text = 'Completed · <model> "long" '.repeat(30);
  const html = renderer.renderMessageHoverRow({ id: 'reply', role: 'assistant', status: 'complete', content: 'Answer' }, { latestReplyAssistantMessageId: 'reply' }, text);
  const dom = new JSDOM(html);
  try {
    const meta = dom.window.document.querySelector('.chat-hover-meta');
    meta.focus();
    assert.equal(dom.window.document.activeElement, meta);
    assert.equal(meta.textContent, text.trim());
    assert.equal(meta.title, text.trim());
    assert.equal(meta.hasAttribute('aria-label'), false);
    assert.equal(meta.querySelector('model'), null);
    for (const button of dom.window.document.querySelectorAll('[data-message-action]')) {
      assert.equal(button.dataset.messageId, 'reply');
    }
    const css = loadCascade();
    assertDeclares(css, '.chat-hover-meta:focus', { 'white-space': 'normal', 'overflow-wrap': 'anywhere' });
    assert.ok(css.rulesFor('.chat-entry:focus-within .chat-hover-row').length > 0, 'a focused entry shows its hover row');
  } finally { dom.window.close(); }
});
const { createArticleMarkupPipeline } = require('../renderer/chat/renderer-render-pipeline-article-markup');
const usage = require('../renderer/chat/renderer-context-usage-utils');
const { buildMessageProjectionFingerprint } = require('../renderer/chat/renderer-message-index-utils');

function footer(messages, turn, target = 'b') {
  let result;
  const pipeline = createArticleMarkupPipeline({ callbacks: {
    getMessageFromCollection: id => messages.find(message => message.id === id),
    deriveActionTargetMessageId: () => target,
    buildAssistantMetaLabel,
    buildMessageTokenMeta: model.buildMessageTokenMeta,
    formatMessageTokenMeta: usage.formatMessageTokenMeta,
    buildShortAssistantMetaLabel,
    formatMessageTokenMetaShort: usage.formatMessageTokenMetaShort,
    formatMessageTerminalTimestamp: format,
    renderMessageHoverRow: (message, options, label, shortLabel) => { result = { target: message.id, label, shortLabel }; return ''; },
  } });
  pipeline.buildTurnArticleMarkup(turn, [{ kind: 'assistant_text', primary_message_id: target }], messages, {});
  return result;
}

test('article uses terminal event time independently of copy target and survives edits/deletion/session changes', () => {
  const messages = [
    { id: 'a', role: 'assistant', status: 'complete', content: '12345678', model_used: 'one' },
    { id: 'b', role: 'assistant', status: 'complete', content: '1234', model_used: 'two', finalizedAt: '2026-09-08T10:00:00Z' },
  ];
  const turn = { turn_id: 'turn', source_message_ids: ['a', 'b'], events: [{ kind: 'complete', status: 'complete', completed_at: '2026-09-08T11:00:00Z' }] };
  const result = footer(messages, turn);
  assert.equal(result.target, 'b');
  assert.match(result.label, /Completed 2026-09-08T11:00:00Z/);
  assert.match(result.label, /one, two/);
  assert.match(result.label, /~3 visible-reply tokens est\. \(whole turn\)/);
  assert.match(footer([{ ...messages[0], content: '1234' }, messages[1]], turn).label, /~2 visible-reply/);
  assert.match(footer([messages[1]], turn).label, /~1 visible-reply/);
  assert.match(footer([{ ...messages[1], model_used: '', content: '123456789' }], turn).label, /Model unknown · ~3/);
});

// Row 192: a message is stamped when it finishes, so the time taken starts at the turn's first phase
// (2026-12-07, sess_1796617370640_c2dedf375660: a stopped turn read 42s after 69s; the first thought fell outside).
test('the time taken starts at the turn\'s first phase or event, never at a regenerated turn\'s prompt', () => {
  const fmt = (value) => `@${value}`;
  const done = { role: 'assistant', status: 'complete', model_used: 'm', timestamp: '2026-11-23T15:37:00.000Z', finalizedAt: '2026-11-23T15:41:12.000Z' };
  const stamped = { role: 'assistant', model_used: 'm', timestamp: '2026-11-23T15:40:24.000Z' };
  const clock = '@2026-11-23T15:41:12.000Z';
  assert.equal(buildShortAssistantMetaLabel(done, fmt, [stamped]), `m · 48s · ${clock}`, 'the stamp alone misses the first thought');
  const phased = { ...stamped, phases: [{ phase_kind: 'reasoning', started_at: '2026-11-23T15:40:00.000Z' }] };
  assert.equal(buildShortAssistantMetaLabel(done, fmt, [phased]), `m · 1m 12s · ${clock}`);
  assert.equal(buildShortAssistantMetaLabel(done, fmt, [{ ...stamped, reasoning_phases: [{ startedAt: '2026-11-23T15:40:12.000Z' }] }]), `m · 1m 00s · ${clock}`);
  const turn = { events: [
    { kind: 'user_prompt', started_at: '2026-11-23T15:00:00.000Z' },
    { kind: 'reasoning_phase', started_at: '2026-11-23T15:39:12.000Z' },
    { kind: 'complete', completed_at: '2026-11-23T15:41:12.000Z' },
  ] };
  assert.equal(buildShortAssistantMetaLabel(done, fmt, [stamped], turn), `m · 2m 00s · ${clock}`, 'events count; the prompt does not');
});

// Row 192 C10: "model · time taken · tokens · clock time"; a turn that did not succeed leads with its status.
test('buildShortAssistantMetaLabel drops Completed and the time qualifier; the full label adds the time taken', () => {
  const fmt = (value) => `@${value}`;
  const base = { role: 'assistant', content: 'x', model_used: 'm', timestamp: '2026-03-12T14:22:00.000Z' };
  const complete = { ...base, status: 'complete', finalizedAt: '2026-03-12T14:23:00.000Z' };
  assert.equal(buildShortAssistantMetaLabel(complete, fmt), 'm · 1m 00s · @2026-03-12T14:23:00.000Z');
  assert.equal(buildAssistantMetaLabel(complete, fmt), 'Completed @2026-03-12T14:23:00.000Z · m · took 1m 00s');

  const cancelled = { ...complete, status: 'error', terminal_status: 'cancelled' };
  assert.equal(buildShortAssistantMetaLabel(cancelled, fmt), 'Stopped · m · 1m 00s · @2026-03-12T14:23:00.000Z');
  assert.equal(buildAssistantMetaLabel(cancelled, fmt), 'Stopped @2026-03-12T14:23:00.000Z · m · took 1m 00s');

  const failed = { ...complete, status: 'error' };
  assert.equal(buildShortAssistantMetaLabel(failed, fmt), 'Failed · m · 1m 00s · @2026-03-12T14:23:00.000Z');

  // Invalid finalizedAt falls back to the message time without the qualifier, and no time taken.
  const fallback = { ...base, status: 'complete', finalizedAt: 'invalid' };
  assert.equal(buildShortAssistantMetaLabel(fallback, fmt), 'm · @2026-03-12T14:22:00.000Z');
  assert.equal(buildAssistantMetaLabel(fallback, fmt), 'Completed · message time @2026-03-12T14:22:00.000Z · m');

  // No time at all: the time is omitted, never "time unknown".
  const noTime = { role: 'assistant', status: 'complete', model_used: 'm' };
  assert.equal(buildShortAssistantMetaLabel(noTime, fmt), 'm');
  assert.equal(buildAssistantMetaLabel(noTime, fmt), 'Completed · time unknown · m');
  const failedNoTime = { ...noTime, status: 'error' };
  assert.equal(buildShortAssistantMetaLabel(failedNoTime, fmt), 'Failed · m');

  // A missing model keeps "Model unknown".
  const noModel = { ...complete, model_used: '' };
  assert.equal(buildShortAssistantMetaLabel(noModel, fmt), 'Model unknown · 1m 00s · @2026-03-12T14:23:00.000Z');

  // Runtime status prefixes lead like the full label.
  assert.equal(buildShortAssistantMetaLabel({ ...complete, runtime_status: 'paused' }, fmt), 'Paused · m · 1m 00s · @2026-03-12T14:23:00.000Z');

  // Same empty cases as the full label.
  assert.equal(buildShortAssistantMetaLabel({ ...complete, status: 'streaming' }, fmt), '');
  assert.equal(buildShortAssistantMetaLabel({ role: 'user', content: 'hi' }, fmt), '');
  assert.equal(buildShortAssistantMetaLabel({ ...complete, kind: 'question_batch' }, fmt), '');

  // A multi-model turn lists every model, like the full label (no start time in these messages: no time taken).
  const turnMessages = [{ model_used: 'one' }, { model_used: 'two' }];
  assert.equal(buildShortAssistantMetaLabel(complete, fmt, turnMessages), 'one, two · @2026-03-12T14:23:00.000Z');
});

test('formatMessageTokenMetaShort is a plain token count without estimates', () => {
  assert.equal(usage.formatMessageTokenMetaShort({ messageTokens: 0 }), '');
  assert.equal(usage.formatMessageTokenMetaShort(undefined), '');
  assert.equal(usage.formatMessageTokenMetaShort({ messageTokens: 1 }), '1 token');
  assert.equal(usage.formatMessageTokenMetaShort({ messageTokens: 412, cumulativeTokens: 9000 }), '412 tokens');
  assert.equal(usage.formatMessageTokenMetaShort({ messageTokens: 2600 }), '2.6k tokens');
  assert.equal(usage.formatMessageTokenMetaShort({ messageTokens: 3, wholeTurn: true }), '3 tokens');
  assert.equal(usage.formatMessageTokenMeta({ messageTokens: 412 }), '~412 tokens est.');
});

test('turn article hands the hover row a short label and keeps the full one', () => {
  const messages = [
    { id: 'a', role: 'assistant', status: 'complete', content: '12345678', model_used: 'one' },
    { id: 'b', role: 'assistant', status: 'complete', content: '1234', model_used: 'two', finalizedAt: '2026-09-08T10:00:00Z' },
  ];
  const turn = { turn_id: 'turn', source_message_ids: ['a', 'b'], events: [{ kind: 'complete', status: 'complete', completed_at: '2026-09-08T11:00:00Z' }] };
  const result = footer(messages, turn);
  assert.equal(result.shortLabel, 'one, two · 3 tokens · 2026-09-08T11:00:00Z');
  assert.match(result.label, /^Completed 2026-09-08T11:00:00Z · one, two · ~3 visible-reply tokens est\. \(whole turn\)$/);
  const stopped = footer(messages, { turn_id: 't', source_message_ids: ['b'], events: [{ kind: 'error', terminal_status: 'cancelled', completed_at: '2026-09-08T11:00:00Z' }] });
  assert.match(stopped.shortLabel, /^Stopped · two · \d+ tokens? · 2026-09-08T11:00:00Z$/);
});

// Row 192 C9: a turn whose only assistant-side row is its error card (or the calm stopped card) still gets the
// details line; a running turn gets none. The error card is a system_notice row with subkind assistant_error
// (renderer-turn-row-projector.js, renderer-turn-reducer-canonical-rows.js), never a row of kind assistant_error.
function turnFooter(messages, turn, rows, target, projectionContext = {}) {
  let result = null;
  const pipeline = createArticleMarkupPipeline({ constants: { MESSAGE_STATUS: { STREAMING: 'streaming' } }, callbacks: {
    getMessageFromCollection: id => messages.find(message => message.id === id),
    deriveActionTargetMessageId: () => target,
    buildAssistantMetaLabel,
    buildMessageTokenMeta: model.buildMessageTokenMeta,
    formatMessageTokenMeta: usage.formatMessageTokenMeta,
    buildShortAssistantMetaLabel,
    formatMessageTokenMetaShort: usage.formatMessageTokenMetaShort,
    formatMessageTerminalTimestamp: format,
    renderMessageHoverRow: (message, options, label, shortLabel) => { result = { target: message.id, label, shortLabel }; return ''; },
  } });
  pipeline.buildTurnArticleMarkup(turn, rows, messages, { projectionContext });
  return result;
}

test('a turn that failed or stopped before any answer text still gets the details line; a running turn gets none', () => {
  const errored = { id: 'e', role: 'assistant', status: 'error', content: '', model_used: 'm',
    timestamp: '2026-11-23T15:40:00Z', finalizedAt: '2026-11-23T15:40:48Z' };
  const turn = { turn_id: 't', source_message_ids: ['e'] };
  const errorRows = [{ kind: 'system_notice', turn_id: 't', primary_message_id: 'e', payload: { subkind: 'assistant_error', stream_error: 'boom' } }];
  const failed = turnFooter([errored], turn, errorRows, 'e');
  assert.ok(failed, 'the failed-before-text turn renders the details line');
  assert.equal(failed.target, 'e');
  assert.equal(failed.shortLabel, 'Failed · m · 48s · 2026-11-23T15:40:48Z');
  assert.match(failed.label, /^Failed 2026-11-23T15:40:48Z · m · took 48s( · |$)/);

  const stopped = turnFooter([{ ...errored, terminal_status: 'cancelled' }], turn, errorRows, 'e');
  assert.equal(stopped.shortLabel, 'Stopped · m · 48s · 2026-11-23T15:40:48Z');

  // Another notice (a compaction hairline) alone is not an outcome card: no details line, as before.
  assert.equal(turnFooter([errored], turn, [{ ...errorRows[0], payload: { subkind: 'context_compacted' } }], 'e'), null);

  // While the turn runs there is no details line, even when an earlier segment has settled.
  const settledSegment = { id: 'a', role: 'assistant', status: 'complete', content: 'Preamble.', model_used: 'm' };
  const liveTurn = { turn_id: 't', source_message_ids: ['a'] };
  const textRows = [{ kind: 'assistant_text', turn_id: 't', primary_message_id: 'a' }];
  assert.equal(turnFooter([settledSegment], liveTurn, textRows, 'a', { liveTurnId: 't' }), null);
  assert.equal(turnFooter([errored], turn, errorRows, 'e', { liveTurnId: 't' }), null);
  assert.ok(turnFooter([settledSegment], liveTurn, textRows, 'a', { liveTurnId: 'other' }), 'a settled text turn keeps its line');
});

test('failed and stopped turn events override completed action messages without losing estimates', () => {
  const messages = [{ id: 'b', role: 'assistant', status: 'complete', content: '1234', model_used: 'saved', finalizedAt: '2026-09-08T10:00:00Z' }];
  for (const [status, label] of [['error', 'Failed'], ['cancelled', 'Stopped']]) {
    const result = footer(messages, { turn_id: 't', source_message_ids: ['b'], events: [{ kind: 'error', terminal_status: status, completed_at: '2026-09-08T11:00:00Z' }] });
    assert.equal(result.target, 'b');
    assert.match(result.label, new RegExp(label + ' 2026-09-08T11:00:00Z'));
    assert.match(result.label, /~1 visible-reply/);
  }
});

test('raw completion events and missing event dates never become failed or invented completion dates', () => {
  const messages = [{ id: 'b', role: 'assistant', status: 'complete', content: '1234', timestamp: '2026-09-08T09:00:00Z', finalizedAt: '2026-09-08T10:00:00Z' }];
  const turn = { source_message_ids: ['b'], events: [{ type: 'turn_completed', ts: '2026-09-08T11:00:00Z' }] };
  assert.match(footer(messages, turn).label, /Completed 2026-09-08T11:00:00Z/);
  turn.events = [{ kind: 'complete', completed_at: 'invalid' }];
  assert.match(footer(messages, turn).label, /Completed 2026-09-08T10:00:00Z/);
  assert.doesNotMatch(footer(messages, turn).label, /09:00|invalid/);

  turn.events = [{ kind: 'complete', completed_at: 'invalid', payload: { completed_at: '2026-09-08T11:00:00Z' } }];
  assert.match(footer(messages, turn).label, /Completed 2026-09-08T11:00:00Z/);

  turn.events = [{ kind: 'complete', completed_at: 'invalid', payload: { completed_at: 'also-invalid' }, ts: 'invalid' }];
  assert.match(footer([{ ...messages[0], finalizedAt: 'also-invalid' }], turn).label, /Completed · message time 2026-09-08T09:00:00Z/);
  assert.doesNotMatch(footer([{ ...messages[0], finalizedAt: 'also-invalid' }], turn).label, /invalid/);
});

test('production terminal events and legacy error projection retain completion provenance', () => {
  const message = {
    id: 'b', role: 'assistant', status: 'complete', content: '1234',
    streamId: 'stream-terminal-footer', timestamp: '2026-09-08T09:00:00Z',
    finalizedAt: '2026-09-08T10:00:00Z', model_used: 'saved',
  };
  const context = {
    turn_id: 'stream-terminal-footer', primary_assistant_message_id: 'b',
    event_id: 'terminal-footer', ordinal: 1,
  };
  const cases = [
    ['complete', undefined, 'Completed'],
    ['error', 'error', 'Failed'],
    ['error', 'cancelled', 'Stopped'],
  ];
  for (const [type, terminal_status, prefix] of cases) {
    const event = buildTurnEventFromStreamPayload({ type, streamId: context.turn_id, terminal_status }, context);
    const label = footer([message], { source_message_ids: ['b'], events: [event] }).label;
    assert.match(label, new RegExp(`${prefix} 2026-09-08T10:00:00Z`));
  }

  const legacy = projectTurnTree(normalizeChatMessages([
    { id: 'u', role: 'user', content: 'Go', streamId: 'stream-legacy-footer' },
    { ...message, streamId: 'stream-legacy-footer', status: 'error', terminal_status: 'cancelled' },
  ])).turns[0];
  assert.ok(legacy.events.some((event) => event.kind === 'assistant_error'));
  const legacyLabel = footer([{ ...message, status: 'error', terminal_status: 'cancelled' }], legacy).label;
  assert.match(legacyLabel, /Stopped 2026-09-08T10:00:00Z/);

  const invalidEventLabel = footer([message], {
    source_message_ids: ['b'],
    events: [{ kind: 'error', terminal_status: 'error', completed_at: 'not-a-date' }],
  }).label;
  assert.match(invalidEventLabel, /Failed 2026-09-08T10:00:00Z/);
  assert.doesNotMatch(invalidEventLabel, /not-a-date|09:00/);
});

test('footer fields invalidate only the changed message projection', () => {
  const message = { id: 'cache', role: 'assistant', status: 'complete', content: 'same' };
  const original = buildMessageProjectionFingerprint(message);
  const sibling = { id: 'sibling', role: 'assistant', content: 'untouched' };
  const stable = buildMessageProjectionFingerprint(sibling);
  for (const field of ['model_used', 'timestamp', 'terminal_status', 'finalizedAt']) {
    assert.notEqual(buildMessageProjectionFingerprint({ ...message, [field]: 'changed' }), original);
    assert.equal(buildMessageProjectionFingerprint(sibling), stable);
  }
});

test('turn metadata counts visible assistant text once and excludes machinery', () => {
  const messages = [
    { id: 'u', role: 'user', content: 'not counted' },
    { id: 'a', role: 'assistant', content: 'duplicate', visible_segments: [{ text: '12345678' }], reasoning: 'hidden' },
    { id: 't', role: 'assistant', kind: 'tool_use', content: 'hidden' },
    { id: 'b', role: 'assistant', content: '1234' },
    { id: 'e', role: 'assistant', kind: 'assistant_error', content: 'notice' },
  ];
  assert.equal(model.buildMessageTokenMeta(messages, ['a', 't', 'b', 'b', 'e']).get('b').messageTokens, 3);
});

test('missing model never inherits session model', () => {
  assert.equal(normalizeMessageFields({ role: 'assistant' }, 'unproven').model_used, '');
  assert.equal(normalizeMessageFields({ role: 'assistant', model_used: 'saved' }, 'other').model_used, 'saved');
});

test('turn label discloses multiple models and message-time fallback', () => {
  const label = buildAssistantMetaLabel({ role: 'assistant', status: 'complete', timestamp: '2026-09-08T12:00:00Z' }, format,
    [{ model_used: 'one' }, { model_used: 'two' }]);
  assert.match(label, /message time/i);
  assert.match(label, /one.*two/);
});

test('invalid terminal date is not presented as a completion time', () => {
  const label = buildAssistantMetaLabel({ role: 'assistant', status: 'error', terminal_status: 'cancelled', finalizedAt: 'invalid' }, format);
  assert.match(label, /Stopped/);
  assert.doesNotMatch(label, /invalid/);
  assert.match(label, /unknown/i);
});

test('a reply with its "Worked for" line above shows no second time in the short label; the full label keeps it', () => {
  const reply = { id: 'r', role: 'assistant', status: 'complete', content: 'x', model_used: 'one', timestamp: '2026-09-08T10:00:00Z', finalizedAt: '2026-09-08T10:02:05Z' };
  assert.match(buildShortAssistantMetaLabel(reply, format, [reply], null, '9 tokens'), /^one · .+ · 9 tokens · 2026-/);
  assert.equal(buildShortAssistantMetaLabel(reply, format, [reply], null, '9 tokens', true), 'one · 9 tokens · 2026-09-08T10:02:05Z');
  assert.match(buildAssistantMetaLabel(reply, format, [reply], null), /took /);
});
