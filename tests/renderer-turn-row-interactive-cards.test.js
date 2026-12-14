'use strict';

// Where a turn's card rows are drawn (renderer/chat/renderer-turn-row-interactive-cards.js): which follow-up
// cards dock at the end of the turn, how a docked card's divider stays put, and the handoff row rule.
// The rendered order is covered in tests/renderer-turn-row-list-utils.test.js and the app-level card test.

const test = require('node:test');
const assert = require('node:assert/strict');
const { isDockedCardRow, isHiddenHandoffRow, leadsIntoCard, splitDockedEntries } = require('../renderer/chat/renderer-turn-row-interactive-cards');

const toolRow = (toolName, state = 'completed', kind = 'tool_call') => ({ kind, payload: { tool_name: toolName, state } });
const resultRow = (payload) => ({ kind: 'tool_result', payload });

test('a follow-up card docks unless its call or its result failed', () => {
  for (const name of ['suggest_next_step', 'propose_session']) {
    assert.equal(isDockedCardRow(toolRow(name)), true, `${name} completed, result folded into the call`);
    for (const state of ['running', 'pending', 'awaiting_approval']) {
      assert.equal(isDockedCardRow(toolRow(name, state)), false, `${name} ${state}: not a card yet, stays where it runs`);
    }
    assert.equal(isDockedCardRow(toolRow(name, 'running'), resultRow({ state: 'completed' })), true, `${name} settled by its result`);
    assert.equal(isDockedCardRow(toolRow(name, 'completed', 'tool_step')), true, `${name} as a tool_step`);
    assert.equal(isDockedCardRow(toolRow(name), resultRow({ state: 'completed' })), true, `${name} with a good result`);
    for (const state of ['errored', 'failed', 'denied', 'interrupted', 'timed_out']) {
      assert.equal(isDockedCardRow(toolRow(name, state)), false, `${name} call ${state}`);
      assert.equal(isDockedCardRow(toolRow(name), resultRow({ state })), false, `${name} result ${state}`);
    }
    assert.equal(isDockedCardRow(toolRow(name), resultRow({ is_error: true })), false, `${name} result is_error`);
    assert.equal(isDockedCardRow(toolRow(name), resultRow({ result_is_error: true })), false, `${name} result_is_error`);
  }
  for (const name of ['propose_command', 'propose_git_action', 'ask_user', 'read_file', 'complete_session_handoff']) {
    assert.equal(isDockedCardRow(toolRow(name)), false, `${name} stays where it ran`);
  }
  assert.equal(isDockedCardRow({ kind: 'assistant_text' }), false);
  assert.equal(isDockedCardRow(null), false);
});

test('text before a follow-up card leads into it unless the call already failed', () => {
  assert.equal(leadsIntoCard(toolRow('suggest_next_step', 'running')), true, 'a card on its way');
  assert.equal(leadsIntoCard(toolRow('propose_session')), true);
  assert.equal(leadsIntoCard(toolRow('suggest_next_step', 'errored')), false);
  assert.equal(leadsIntoCard({ kind: 'tool_call', payload: { tool_name: 'suggest_next_step', state: 'completed', result_is_error: true } }), false);
  assert.equal(leadsIntoCard(toolRow('ask_user')), false, 'questions have their own rule');
});

test('docked cards move after the rest, stamped, and a divider they carried stays in place', () => {
  const entry = (id, toolName, divider = '') => ({
    row: toolName ? toolRow(toolName) : { kind: 'assistant_text' },
    markup: `<${id}>`, dividerMarkup: divider ? `[${divider}]` : '', dividers: divider ? [{ kind: 'divider', id: divider }] : [],
  });
  const stamp = (markup) => `${markup}*`;
  const { entries, docked } = splitDockedEntries([
    entry('reply'), entry('card', 'suggest_next_step', 'gap1'), entry('filler'), entry('late', 'propose_session', 'gap2'),
  ], stamp);
  assert.deepEqual(entries.map((e) => [e.markup, e.dividerMarkup]), [['<reply>', ''], ['<filler>', '[gap1]']],
    'the card\'s divider moves to the next entry drawn in order');
  assert.deepEqual(entries[1].dividers.map((d) => d.id), ['gap1']);
  assert.deepEqual(docked.map((e) => [e.markup, e.dividerMarkup]), [['<card>*', '[gap2]'], ['<late>*', '']],
    'a divider with nothing after it goes before the docked cards');

  const plain = [entry('a'), entry('b', 'read_file')];
  const split = splitDockedEntries(plain, stamp);
  assert.deepEqual(split.docked, []);
  assert.equal(split.entries[0], plain[0], 'entries with nothing docked are passed through untouched');
  assert.equal(split.entries[1], plain[1]);
});

test('the handoff preparation row hides while it runs or once it succeeded, never when it failed', () => {
  const handoff = (state) => toolRow('complete_session_handoff', state);
  assert.equal(isHiddenHandoffRow(handoff('running')), true, 'running, no result yet');
  assert.equal(isHiddenHandoffRow(handoff('completed'), resultRow({ state: 'completed', metadata: { result_kind: 'session_handoff' } })), true);
  assert.equal(isHiddenHandoffRow(handoff('completed'), resultRow({ state: 'completed', metadata: { result_kind: 'other' } })), false);
  assert.equal(isHiddenHandoffRow(handoff('completed'), resultRow({ state: 'errored' })), false);
  assert.equal(isHiddenHandoffRow(handoff('abandoned')), false);
  assert.equal(isHiddenHandoffRow(toolRow('read_file', 'running')), false);
});
