'use strict';

// Sibling of tests/chat-message-utils.test.js (kept under the 600-line
// test-file ratchet): per-turn meta-label provenance + terminal-status
// preservation, from the 2026-07-20 GUI-pass findings remediation.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeChatMessage,
  buildAssistantMetaLabel,
} = require('../renderer/chat/chat-message-utils');

test('buildAssistantMetaLabel appends per-turn model provenance (GUI finding 2026-07-20)', () => {
  const formatTime = (value) => `@ ${value}`;
  const modelMessage = normalizeChatMessage({
    id: 'assistant_model_1',
    role: 'assistant',
    content: 'done',
    timestamp: '2026-07-20T10:00:00.000Z',
    model_used: 'ornith:9b-48k',
  });
  assert.equal(
    buildAssistantMetaLabel(modelMessage, formatTime),
    'Completed · message time @ 2026-07-20T10:00:00.000Z · ornith:9b-48k'
  );
});

test('buildAssistantMetaLabel reads Stopped, not Failed, for cancelled turns', () => {
  const formatTime = (value) => `@ ${value}`;
  const stoppedMessage = normalizeChatMessage({
    id: 'assistant_stop_1',
    role: 'assistant',
    content: 'partial answer',
    timestamp: '2026-07-20T10:01:00.000Z',
    status: 'cancelled',
    finalizedAt: '2026-07-20T10:01:05.000Z',
  });
  assert.equal(
    buildAssistantMetaLabel(stoppedMessage, formatTime),
    'Stopped @ 2026-07-20T10:01:05.000Z · Model unknown · took 5.0s'
  );
});

test('normalizeChatMessage preserves an explicit terminal_status through re-normalization', () => {
  // setSessionMessages re-normalizes every write;
  // deriving terminal_status from the already-coarsened status erased live
  // cancellations, so the turn read "Failed" until hydration replaced it.
  const live = normalizeChatMessage({
    id: 'assistant_live_cancel',
    role: 'assistant',
    content: 'partial',
    timestamp: '2026-07-20T11:00:00.000Z',
    status: 'error',
    terminal_status: 'cancelled',
    finalizedAt: '2026-07-20T11:00:05.000Z',
  });
  assert.equal(live.terminal_status, 'cancelled');
  assert.equal(
    buildAssistantMetaLabel(live, (value) => `@ ${value}`),
    'Stopped @ 2026-07-20T11:00:05.000Z · Model unknown · took 5.0s'
  );
});

test('a command result no model produced leaves the model out of its footer', () => {
  const at = '2026-07-20T10:00:00.000Z';
  const card = { id: 'out', role: 'assistant', kind: 'slash_command_output', content: 'Remembered', timestamp: at, finalizedAt: at };
  const { buildShortAssistantMetaLabel } = require('../renderer/chat/chat-message-utils');
  assert.equal(buildAssistantMetaLabel(card, (value) => value), `Completed ${at}`);
  assert.equal(buildShortAssistantMetaLabel(card, () => '10:00', [card]), '10:00');
});

test('a stopped reply names the model that wrote it, without "Model unknown" from the row that says it stopped', () => {
  const { buildShortAssistantMetaLabel } = require('../renderer/chat/chat-message-utils');
  const at = '2026-07-20T10:00:00.000Z';
  const reply = { id: 'a1', role: 'assistant', content: 'partial', timestamp: at, status: 'complete', model_used: 'ornith:9b-48k' };
  const row = (status) => ({ id: 'e1', role: 'assistant', kind: 'assistant_error', content: '', timestamp: at, finalizedAt: at, status: 'error', terminal_status: status });
  const footer = (status) => buildShortAssistantMetaLabel(row(status), () => '10:00', [reply, row(status)]);
  assert.match(footer('cancelled'), /ornith:9b-48k/);
  assert.doesNotMatch(footer('cancelled'), /Model unknown/);
  assert.match(footer('error'), /ornith:9b-48k, Model unknown/);
});

// A persisted denied turn: no error row, only the answered card and the refused call among the turn's events.
const DENIED_TURN_EVENTS = [
  { kind: 'assistant_text_segment' }, { kind: 'tool_use' },
  { kind: 'approval_resolved', payload: { approval_state: 'denied' } },
  { kind: 'tool_result', status: 'denied', payload: { approval_state: 'denied' } },
];
const replyBeforeCard = () => normalizeChatMessage({ id: 'a1', role: 'assistant', content: 'Writing.',
  timestamp: '2026-07-20T10:00:00.000Z', model_used: 'm1' });
const footerOf = (message, events) => {
  const { buildShortAssistantMetaLabel } = require('../renderer/chat/chat-message-utils');
  return buildShortAssistantMetaLabel(message, () => '10:00', [message], events && { events });
};

test('a turn the user ended with Deny reads Denied, live and reopened', () => {
  assert.match(footerOf(replyBeforeCard(), DENIED_TURN_EVENTS), /^Denied · m1/);
  const live = normalizeChatMessage({ ...replyBeforeCard(), status: 'error', terminal_status: 'denied', terminal_subcode: 'user_explicit' });
  assert.match(footerOf(live, [...DENIED_TURN_EVENTS, { kind: 'error', terminal_status: 'denied' }]), /^Denied · m1/);
  // The saved turn is marked failed as a whole; the row says nothing more than that.
  assert.match(footerOf({ ...replyBeforeCard(), runtime_status: 'failed' }, DENIED_TURN_EVENTS), /^Denied · m1/);
  assert.match(footerOf({ ...replyBeforeCard(), runtime_status: 'failed' }, DENIED_TURN_EVENTS.slice(0, 2)), /^Failed/);
});

test('a denial the turn went on from does not name its end', () => {
  assert.doesNotMatch(footerOf(replyBeforeCard(), [...DENIED_TURN_EVENTS, { kind: 'assistant_text_segment' }]), /Denied|Failed/);
  const failed = normalizeChatMessage({ ...replyBeforeCard(), status: 'error', terminal_status: 'runtime_error' });
  assert.match(footerOf(failed, [...DENIED_TURN_EVENTS, { kind: 'assistant_error', terminal_status: 'runtime_error' }]), /^Failed/);
  const refused = normalizeChatMessage({ ...replyBeforeCard(), status: 'error', terminal_status: 'denied', terminal_subcode: 'policy_dangerous_tool' });
  assert.match(footerOf(refused), /^Failed/);
});
