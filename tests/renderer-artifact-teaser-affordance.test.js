'use strict';

// W1-5 (studio removal) — the built-in fallback artifact teaser in
// renderer-turn-row-render-utils.js renders its title button as the 'panel'
// action (opens the artifact review panel beside chat); the old 'studio'
// action and the flag-gated extra ⤢ icon are retired.
// Lives in its own file: the main turn-row suite sits at the file-size cap.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createTurnRowRenderUtils } = require('../renderer/chat/renderer-turn-row-render-utils');

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function createRenderer(overrides = {}) {
  return createTurnRowRenderUtils({
    MESSAGE_STATUS: { STREAMING: 'streaming' },
    escapeHtml,
    ...overrides,
  });
}

function toolResultRow(callId, artifactId) {
  return [{
    row_id: `row:teaser-${callId}`,
    turn_id: 'turn_teaser',
    kind: 'tool_result',
    primary_message_id: 'tool_use_teaser',
    tool_call_id: callId,
    payload: {
      tool_call_id: callId,
      tool_name: 'Write',
      output_text: 'done',
      state: 'completed',
      generated_artifacts: [{ artifact_id: artifactId, title: 'notes.txt' }],
    },
  }];
}

test('teaser title button routes to the panel action (studio retired, W1-5)', () => {
  const renderer = createRenderer();
  const html = renderer.buildTurnRowListMarkup(toolResultRow('call-t1', 'artifact_teaser_on'), []);
  assert.doesNotMatch(html, /data-inv-artifact-action="studio"/, 'studio action is gone');
  const titleButton = html.match(/<button[^>]*data-inv-artifact-action="panel"[^>]*>([\s\S]*?)<\/button>/);
  assert.ok(titleButton, 'title button carries the panel action');
  assert.match(titleButton[1], /notes\.txt/, 'title button shows the artifact title');
  // Exactly one panel control — the redundant extra ⤢ icon is retired.
  assert.equal((html.match(/data-inv-artifact-action="panel"/g) || []).length, 1);
});

test('teaser markup needs no feature flags (panel is core)', () => {
  const withFlags = createRenderer({ getFeatureFlags: () => ({}) });
  const withoutFlags = createRenderer();
  const a = withFlags.buildTurnRowListMarkup(toolResultRow('call-t0', 'artifact_teaser_off'), []);
  const b = withoutFlags.buildTurnRowListMarkup(toolResultRow('call-t0', 'artifact_teaser_off'), []);
  assert.equal(a, b);
  assert.match(a, /data-inv-artifact-action="panel"/);
});

// 2026-12-05: a step that made an artifact showed a filled card under its line that repeated the
// step's own words. It is now one Open button on the step's line, like Review changes on an edit.
function pairedRows(callId, artifacts) {
  const base = { turn_id: 'turn_open', primary_message_id: 'msg_open', tool_call_id: callId };
  return [
    { ...base, row_id: `row:call-${callId}`, kind: 'tool_call',
      payload: { tool_call_id: callId, tool_name: 'create_artifact', state: 'completed', input: { title: 'Wave C plan' } } },
    { ...base, row_id: `row:res-${callId}`, kind: 'tool_result',
      payload: { tool_call_id: callId, tool_name: 'create_artifact', state: 'completed', output_text: 'done', generated_artifacts: artifacts } },
  ];
}

test('a step that made an artifact carries one Open button on its own line, not a card under it', () => {
  const html = createRenderer().buildTurnRowListMarkup(pairedRows('call-o1', [{ artifact_id: 'art_open', title: 'Wave C plan & decisions' }]), []);
  assert.doesNotMatch(html, /inv-artifact-card/, 'no card under the step');
  const open = html.match(/<button[^>]*class="tool-call-artifact-open"[^>]*>([^<]*)<\/button>/);
  assert.ok(open, 'an Open button');
  assert.equal(open[1], 'Open');
  assert.match(open[0], /data-inv-artifact-action="panel"/);
  assert.match(open[0], /data-artifact-id="art_open"/);
  assert.match(open[0], /title="Open Wave C plan &amp; decisions beside the chat"/);
  const toggle = html.slice(html.indexOf('data-tool-row-toggle="true"'), html.indexOf('tool-call-row-body'));
  assert.ok(toggle.includes('tool-call-artifact-open'), 'the button is on the step\'s line (its header)');
  assert.match(html, /data-run-foldable="false"/, 'the step keeps its own line: it never folds into a run');
});

test('a step with several artifacts names each on its Open button', () => {
  const html = createRenderer().buildTurnRowListMarkup(pairedRows('call-o2', [
    { artifact_id: 'art_a', title: 'Plan' }, { artifact_id: 'art_b', title: 'Data' },
  ]), []);
  const labels = [...html.matchAll(/class="tool-call-artifact-open"[^>]*>([^<]*)</g)].map((match) => match[1]);
  assert.deepEqual(labels, ['Plan', 'Data']);
});
